// language: JavaScript (Node.js 18+), file: index.js
// Telegram video downloader — accepts any yt-dlp-supported URL, downloads, uploads back.
// Prefers a bundled yt-dlp at ./.bin/yt-dlp, falls back to PATH.
'use strict';

const TelegramBot = require('node-telegram-bot-api');
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TOKEN = process.env.BOT_TOKEN || '9077957215:AAFdCzUfeYzdmzYL1RjUxIxHTShg3dS7xvg'; // rotate after testing
const bot = new TelegramBot(TOKEN, { polling: true });

// Telegram Bot API default upload ceiling is 50 MB. Local API server raises this to 2 GB.
const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;

// Bundled binary takes precedence — Render build drops it in ./.bin
const BUNDLED_YTDLP = path.join(__dirname, '.bin', 'yt-dlp');
const YTDLP = fs.existsSync(BUNDLED_YTDLP) ? BUNDLED_YTDLP : 'yt-dlp';

// ffmpeg is optional — if missing, we fall back to single-file formats that need no merge.
const HAS_FFMPEG = (() => {
  try {
    const r = require('child_process').spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' });
    return r.status === 0;
  } catch { return false; }
})();

const WORK_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-video-'));
const active = new Map(); // chatId -> child process (for /cancel)

function humanSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
}

// Format selector: merge (best quality) when ffmpeg exists, single-file fallback otherwise.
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
    p.on('close', c => c === 0 ? resolve() : reject(new Error(errBuf.slice(-400) || `yt-dlp exited ${c}`)));
    p.on('error', reject);

    // caller can kill via the returned handle through active map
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

async function handleUrl(msg, url) {
  const chatId = msg.chat.id;
  const status = await bot.sendMessage(chatId, '⏳ Fetching media info…');

  let title = 'video';
  try {
    const meta = await probeMeta(url);
    title = (meta.title || 'video').slice(0, 120);
    await bot.editMessageText(
      `⏳ Downloading: ${title}\n${meta.duration ? `⏱ ${Math.round(meta.duration)}s • ` : ''}${meta.extractor || ''}`,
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
        `⏳ Downloading: ${title}\n${whole}%`,
        { chat_id: chatId, message_id: status.message_id }
      ).catch(() => {});
    }
  };

  // wire the live proc into active map so /cancel can kill it
  downloadTo._onSpawn = (p) => active.set(chatId, p);

  try {
    await downloadTo(url, jobDir, onProgress);
    active.delete(chatId);

    const filePath = findOutput(jobDir);
    if (!filePath) throw new Error('No output file produced.');

    const size = fs.statSync(filePath).size;
    await bot.editMessageText(
      `📤 Uploading: ${title}\n${humanSize(size)}`,
      { chat_id: chatId, message_id: status.message_id }
    );

    if (size > MAX_UPLOAD_BYTES) {
      await bot.editMessageText(
        `⚠️ File is ${humanSize(size)} — exceeds the 50 MB Bot API upload limit.\n` +
        `Run a local Bot API server (raises limit to 2 GB) or use a smaller format.\n` +
        `Source: ${url}`,
        { chat_id: chatId, message_id: status.message_id }
      );
      return;
    }

    await bot.sendVideo(chatId, filePath, {
      caption: title.slice(0, 1000),
      supports_streaming: true,
    }, {
      filename: path.basename(filePath),
      contentType: 'video/mp4',
    });

    await bot.deleteMessage(chatId, status.message_id).catch(() => {});
  } catch (err) {
    active.delete(chatId);
    await bot.editMessageText(
      `❌ Download failed: ${String(err.message).slice(0, 300)}`,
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
  if (!text) return;

  if (text === '/start' || text === '/help') {
    return bot.sendMessage(chatId,
      '🎬 Send me any video link — YouTube, TikTok, Instagram, Twitter/X, Reddit, Vimeo, Facebook, direct MP4 URLs, and anything yt-dlp supports.\n\n' +
      `Engine: ${YTDLP}\nffmpeg: ${HAS_FFMPEG ? 'yes (best quality merge)' : 'no (single-file fallback)'}\n\n` +
      'Commands:\n/start — this message\n/cancel — stop the current download'
    );
  }

  if (text === '/cancel') {
    const p = active.get(chatId);
    if (p) { p.kill('SIGKILL'); active.delete(chatId); return bot.sendMessage(chatId, '🛑 Cancelled.'); }
    return bot.sendMessage(chatId, 'Nothing to cancel.');
  }

  const urlMatch = text.match(/https?:\/\/\S+/i);
  if (!urlMatch) return bot.sendMessage(chatId, 'Send me a video URL.');

  await handleUrl(msg, urlMatch[0]);
});

bot.on('polling_error', (e) => console.error('[polling]', e.message));

process.on('SIGINT', () => {
  fs.rmSync(WORK_DIR, { recursive: true, force: true });
  process.exit(0);
});

console.log(`Bot running. Engine: ${YTDLP}. ffmpeg: ${HAS_FFMPEG ? 'yes' : 'no'}. Work dir: ${WORK_DIR}`);
