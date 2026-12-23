// لغة: JavaScript (Node.js 18+)، الملف: index.js
// بوت تنزيل الفيديوهات عبر تيليغرام — يدعم روابط yt-dlp وينزل الملفات ويرسلها للمستخدم.
// يستخدم ملف yt-dlp المدمج داخل ./.bin أولًا، ثم يبحث عنه في مسار النظام.
'use strict';

const TelegramBot = require('node-telegram-bot-api');
const { spawn } = require('child_process');
const http = require('http');
const https = require('https');
const { createHmac } = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TOKEN = process.env.BOT_TOKEN;
if (!TOKEN) {
  console.error('يرجى تعيين متغير البيئة BOT_TOKEN.');
  process.exit(1);
}
const RENDER_URL = process.env.RENDER_EXTERNAL_URL;
const bot = new TelegramBot(TOKEN, { polling: !RENDER_URL });

// الحد الافتراضي لرفع الملفات عبر Telegram Bot API هو 50 ميغابايت. الخادم المحلي يرفع الحد إلى 2 غيغابايت.
const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;
const MAX_PHOTO_BYTES = 10 * 1024 * 1024;
const IMAGE_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif', '.bmp']);

// الملف المدمج له الأولوية — خدمة Render تضعه داخل ./.bin
const BUNDLED_YTDLP = path.join(__dirname, '.bin', 'yt-dlp');
const YTDLP = fs.existsSync(BUNDLED_YTDLP) ? BUNDLED_YTDLP : 'yt-dlp';

// ffmpeg اختياري — عند غيابه نستخدم صيغة ملف واحد لا تحتاج دمجًا.
const HAS_FFMPEG = (() => {
  try {
    const r = require('child_process').spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' });
    return r.status === 0;
  } catch { return false; }
})();

const WORK_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-video-'));
const active = new Map(); // معرّف المحادثة -> عملية التنزيل (لأمر /cancel)

function humanSize(bytes) {
  if (bytes < 1024) return `${bytes} بايت`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} كيلوبايت`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} ميغابايت`;
  return `${(bytes / 1024 ** 3).toFixed(2)} غيغابايت`;
}

// اختيار الجودة: دمج أفضل صيغة عند توفر ffmpeg، وإلا استخدام صيغة ملف واحد.
function formatSelector() {
  return HAS_FFMPEG
    ? 'bv*[ext=mp4]+ba[ext=m4a]/b[ext=mp4]/bv*+ba/b'
    : 'b[ext=mp4]/b';
}

function probeMeta(url) {
  return new Promise((resolve, reject) => {
    const p = spawn(YTDLP, ['--no-playlist', '--dump-single-json', '--skip-download', url]);
    let out = '', err = '';
    p.stdout.on('data', d => out += d);
    p.stderr.on('data', d => err += d);
    p.on('close', c => c === 0 ? resolve(JSON.parse(out)) : reject(new Error(err.slice(-200))));
    p.on('error', reject);
  });
}

function downloadTo(url, jobDir, onProgress) {
  return new Promise((resolve, reject) => {
    const template = path.join(jobDir, '%(title).120B [%(id)s].%(ext)s');
    const args = [
      '--no-playlist',
      '--no-warnings',
      '-f', formatSelector(),
      '--newline',
      '-o', template,
    ];
    if (HAS_FFMPEG) args.push('--merge-output-format', 'mp4');
    args.push(url);

    const p = spawn(YTDLP, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let errBuf = '';
    p.stdout.on('data', d => {
      const m = d.toString().match(/\[download\]\s+(\d+(?:\.\d+)?)%/);
      if (m && onProgress) onProgress(parseFloat(m[1]));
    });
    p.stderr.on('data', d => errBuf += d.toString());
    p.on('close', c => c === 0 ? resolve() : reject(new Error(errBuf.slice(-400) || `أوقف yt-dlp التنفيذ برمز الخطأ ${c}`)));
    p.on('error', reject);

    // يمكن إيقاف العملية من قائمة التنزيلات النشطة
    downloadTo._lastProc = p;
    if (downloadTo._onSpawn) downloadTo._onSpawn(p);
  });
}

function findOutput(dir) {
  const files = fs.readdirSync(dir)
    .map(f => ({ f, p: path.join(dir, f) }))
    .filter(x => fs.statSync(x.p).isFile())
    .sort((a, b) => fs.statSync(b.p).mtimeMs - fs.statSync(a.p).mtimeMs);
  return files.length ? files[0].p : null;
}

function requestUrl(url, method = 'GET', redirectCount = 0) {
  return new Promise((resolve, reject) => {
    if (redirectCount > 5) {
      reject(new Error('تجاوزت عدد عمليات إعادة التوجيه المسموح بها.'));
      return;
    }

    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      reject(new Error('رابط غير صالح.'));
      return;
    }

    if (!['http:', 'https:'].includes(parsed.protocol)) {
      reject(new Error('نوع الرابط غير مدعوم.'));
      return;
    }

    const client = parsed.protocol === 'https:' ? https : http;
    const req = client.request(parsed, { method }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
        res.resume();
        resolve(requestUrl(new URL(res.headers.location, parsed).toString(), method, redirectCount + 1));
        return;
      }
      resolve(res);
    });
    req.setTimeout(30000, () => req.destroy(new Error('انتهت مهلة الاتصال بالرابط.')));
    req.on('error', reject);
    req.end();
  });
}

async function inspectImageUrl(url) {
  let pathname;
  try {
    pathname = new URL(url).pathname.toLowerCase();
  } catch {
    return false;
  }

  if (IMAGE_EXTENSIONS.has(path.extname(pathname))) return true;

  try {
    const res = await requestUrl(url, 'HEAD');
    res.resume();
    return res.statusCode >= 200 &&
      res.statusCode < 500 &&
      /^image\/(?:jpeg|png|webp|gif|bmp)/i.test(res.headers['content-type'] || '');
  } catch {
    return false;
  }
}

async function downloadImageTo(url, jobDir) {
  const res = await requestUrl(url, 'GET');
  if (res.statusCode < 200 || res.statusCode >= 300) {
    res.resume();
    throw new Error('تعذر جلب الصورة.');
  }

  const contentType = (res.headers['content-type'] || '').toLowerCase();
  if (!/^image\/(?:jpeg|png|webp|gif|bmp)/i.test(contentType)) {
    res.resume();
    throw new Error('الرابط لا يشير إلى صورة مدعومة.');
  }

  const declaredSize = Number(res.headers['content-length']);
  if (Number.isFinite(declaredSize) && declaredSize > MAX_PHOTO_BYTES) {
    res.resume();
    throw new Error('حجم الصورة يتجاوز الحد المسموح للإرسال.');
  }

  let extension = '.jpg';
  if (contentType.includes('png')) extension = '.png';
  else if (contentType.includes('webp')) extension = '.webp';
  else if (contentType.includes('gif')) extension = '.gif';
  else if (contentType.includes('bmp')) extension = '.bmp';

  const filePath = path.join(jobDir, `image${extension}`);
  await new Promise((resolve, reject) => {
    const file = fs.createWriteStream(filePath);
    let downloadedBytes = 0;
    res.on('data', (chunk) => {
      downloadedBytes += chunk.length;
      if (downloadedBytes > MAX_PHOTO_BYTES) {
        res.destroy();
        file.destroy();
        fs.rmSync(filePath, { force: true });
        reject(new Error('حجم الصورة يتجاوز الحد المسموح للإرسال.'));
      }
    });
    res.pipe(file);
    file.on('finish', resolve);
    file.on('error', reject);
    res.on('error', reject);
  });

  return filePath;
}

async function handleImageUrl(msg, url) {
  const chatId = msg.chat.id;
  const status = await bot.sendMessage(chatId, '⏳ جارٍ تنزيل الصورة…');
  const jobDir = fs.mkdtempSync(path.join(WORK_DIR, 'image-'));

  try {
    const filePath = await downloadImageTo(url, jobDir);
    await bot.sendPhoto(chatId, filePath, {
      caption: 'تم تنزيل الصورة بنجاح.',
    }, {
      filename: path.basename(filePath),
      contentType: path.extname(filePath).toLowerCase() === '.jpg' ||
        path.extname(filePath).toLowerCase() === '.jpeg'
        ? 'image/jpeg'
        : `image/${path.extname(filePath).slice(1).toLowerCase()}`,
    });
    await bot.deleteMessage(chatId, status.message_id).catch(() => {});
  } catch (err) {
    console.error('تعذر تنزيل الصورة:', err.message);
    await bot.editMessageText(
      '❌ تعذر تنزيل الصورة. تحقق من الرابط وحاول مرة أخرى.',
      { chat_id: chatId, message_id: status.message_id }
    ).catch(() => {});
  } finally {
    fs.rmSync(jobDir, { recursive: true, force: true });
  }
}

async function handleUrl(msg, url) {
  const chatId = msg.chat.id;
  const status = await bot.sendMessage(chatId, '⏳ جارٍ جلب معلومات الوسائط…');

  let duration = '';
  try {
    const meta = await probeMeta(url);
    if (meta.duration) duration = `\n⏱ مدة الفيديو: ${Math.round(meta.duration)} ثانية`;
    await bot.editMessageText(
      `⏳ جارٍ تنزيل الفيديو${duration}`,
      { chat_id: chatId, message_id: status.message_id }
    );
  } catch { /* title probe is best-effort */ }

  const jobDir = fs.mkdtempSync(path.join(WORK_DIR, 'job-'));
  let lastPct = -1;
  const onProgress = (pct) => {
    const whole = Math.floor(pct);
    if (whole >= lastPct + 20 && whole < 100) {
      lastPct = whole;
      bot.editMessageText(
        `⏳ جارٍ تنزيل الفيديو: ${whole}%`,
        { chat_id: chatId, message_id: status.message_id }
      ).catch(() => {});
    }
  };

  // ربط العملية النشطة حتى يمكن إيقافها عبر /cancel
  downloadTo._onSpawn = (p) => active.set(chatId, p);

  try {
    await downloadTo(url, jobDir, onProgress);
    active.delete(chatId);

    const filePath = findOutput(jobDir);
    if (!filePath) throw new Error('تعذر إنشاء ملف التنزيل.');

    const size = fs.statSync(filePath).size;
    await bot.editMessageText(
      `📤 جارٍ إرسال الفيديو\nالحجم: ${humanSize(size)}`,
      { chat_id: chatId, message_id: status.message_id }
    );

    if (size > MAX_UPLOAD_BYTES) {
      await bot.editMessageText(
        `⚠️ حجم الملف ${humanSize(size)} ويتجاوز الحد الأقصى للإرسال، وهو 50 ميغابايت.\n` +
        `أرسل رابط فيديو بجودة أو حجم أقل.\n` +
        `الرابط: ${url}`,
        { chat_id: chatId, message_id: status.message_id }
      );
      return;
    }

    await bot.sendVideo(chatId, filePath, {
      caption: 'تم تنزيل الفيديو بنجاح.',
      supports_streaming: true,
    }, {
      filename: path.basename(filePath),
      contentType: 'video/mp4',
    });

    await bot.deleteMessage(chatId, status.message_id).catch(() => {});
  } catch (err) {
    active.delete(chatId);
    console.error('تعذر تنزيل الفيديو:', err.message);
    await bot.editMessageText(
      '❌ تعذر تنزيل الفيديو. تحقق من الرابط وحاول مرة أخرى.',
      { chat_id: chatId, message_id: status.message_id }
    ).catch(() => {});
  } finally {
    downloadTo._onSpawn = null;
    fs.rmSync(jobDir, { recursive: true, force: true });
  }
}

bot.on('message', async (msg) => {
  const chatId = msg.chat.id;
  const text = (msg.text || '').trim();
  if (!text) {
    if (msg.photo && msg.photo.length) {
      const photo = msg.photo[msg.photo.length - 1];
      return bot.sendPhoto(chatId, photo.file_id, {
        caption: 'تم استلام الصورة بنجاح.',
      });
    }
    return;
  }

  if (text === '/start' || text === '/help') {
    return bot.sendMessage(chatId,
      '🎬 أرسل رابط الفيديو أو الصورة وسأتولى تنزيله وإرساله إليك.\n\n' +
      'يمكنك إرسال روابط يوتيوب وتيك توك وإنستغرام وإكس وريديت وفيميو وفيسبوك، وروابط الوسائط المباشرة، أو إرسال صورة مباشرة.'
    );
  }

  if (text === '/cancel') {
    const p = active.get(chatId);
    if (p) { p.kill('SIGKILL'); active.delete(chatId); return bot.sendMessage(chatId, '🛑 تم إلغاء التنزيل.'); }
    return bot.sendMessage(chatId, 'لا يوجد تنزيل لإلغائه حاليًا.');
  }

  const urlMatch = text.match(/https?:\/\/\S+/i);
  if (!urlMatch) return bot.sendMessage(chatId, 'أرسل رابط الفيديو أو الصورة أولًا.');

  const url = urlMatch[0];
  if (await inspectImageUrl(url)) {
    await handleImageUrl(msg, url);
  } else {
    await handleUrl(msg, url);
  }
});

bot.on('polling_error', (e) => console.error('[الاتصال]', e.message));

if (RENDER_URL) {
  const port = Number(process.env.PORT || 10000);
  const secret = createHmac('sha256', TOKEN).update('render-telegram-webhook').digest('hex');
  const webhookUrl = new URL('/telegram-webhook', RENDER_URL).toString();
  const server = http.createServer((req, res) => {
    if (req.method !== 'POST' || req.url !== '/telegram-webhook') {
      res.writeHead(404).end();
      return;
    }

    if (req.headers['x-telegram-bot-api-secret-token'] !== secret) {
      res.writeHead(403).end();
      return;
    }

    let body = '';
    let tooLarge = false;
    req.on('data', (chunk) => {
      body += chunk;
      if (body.length > 1024 * 1024) tooLarge = true;
    });
    req.on('end', () => {
      if (tooLarge) {
        res.writeHead(413).end();
        return;
      }
      try {
        bot.processUpdate(JSON.parse(body));
        res.writeHead(200).end('ok');
      } catch (err) {
        console.error('تعذر معالجة تحديث تيليغرام:', err.message);
        res.writeHead(400).end();
      }
    });
  });

  server.listen(port, '0.0.0.0', () => {
    bot.setWebHook(webhookUrl, { secret_token: secret })
      .then(() => console.log(`البوت يعمل عبر الاتصال الآمن على المنفذ ${port}.`))
      .catch((err) => {
        console.error('تعذر إعداد استقبال رسائل تيليغرام:', err.message);
        server.close(() => process.exit(1));
      });
  });
} else {
  console.log('البوت يعمل عبر الاستطلاع الدوري.');
}

process.on('SIGINT', () => {
  fs.rmSync(WORK_DIR, { recursive: true, force: true });
  process.exit(0);
});

console.log(`محرك التنزيل: ${YTDLP}. ffmpeg: ${HAS_FFMPEG ? 'متوفر' : 'غير متوفر'}. مجلد العمل: ${WORK_DIR}`);
