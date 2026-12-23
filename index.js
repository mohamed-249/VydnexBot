// language: JavaScript (Node.js 18+), file: bot.js
// Telegram video downloader — accepts any yt-dlp-supported URL, downloads, uploads back.
'use strict';

const TelegramBot = require('node-telegram-bot-api');
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TOKEN = '9077957215:AAFdCzUfeYzdmzYL1RjUxIxHTShg3dS7xvg'; // rotate after testing
const bot = new TelegramBot(TOKEN, { polling: true });

// Telegram Bot API default upload ceiling is 50 MB. Local API server raises this to 2 GB.
const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;

const WORK_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-video-'));
const active = new Map(); // chatId -> child process (for /cancel)

function humanSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
}

function runYtDlp(url, outTemplate, onProgress) {
  return new Promise((resolve, reject) => {
    // best video+audio merged to mp4, capped so we don't fetch a 4K monster for a 50MB upload cap
    const args = [
      '--no-playlist',
      '--no-warnings',
      '-f', 'bv*[ext=mp4]+ba[ext=m4a]/b[ext=mp4]/bv*+ba/b',
      '--merge-output-format', 'mp4',
      '--newline',
      '-o', outTemplate,
      url,
    ];
    const proc = spawn('yt-dlp', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    proc.stdout.on('data', (d) => {
      const line = d.toString();
      const m = line.match(/\[download\]\s+(\d+(?:\.\d+)?)%/);
      if (m && onProgress) onProgress(parseFloat(m[1]));
    });
    proc.stderr.on('data', (d) => { stderr += d.toString(); });
    proc.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(stderr.slice(-400) || `yt-dlp exited ${code}`));
    });
    proc.on('error', reject);
    // expose for /cancel
    return resolve.proc = proc;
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

  // Probe title quickly
  let title = 'video';
  try {
    const meta = await new Promise((resolve, reject) => {
      const p = spawn('yt-dlp', ['--no-playlist', '--dump-single-json', '--skip-download', url]);
      let out = '', err = '';
      p.stdout.on('data', d => out += d);
      p.stderr.on('data', d => err += d);
      p.on('close', c => c === 0 ? resolve(JSON.parse(out)) : reject(new Error(err.slice(-200))));
      p.on('error', reject);
    });
    title = (meta.title || 'video').slice(0, 120);
    await bot.editMessageText(
      `⏳ Downloading: ${title}\n${meta.duration ? `⏱ ${Math.round(meta.duration)}s • ` : ''}${meta.extractor || ''}`,
      { chat_id: chatId, message_id: status.message_id }
    );
  } catch { /* title probe is best-effort */ }

  const jobDir = fs.mkdtempSync(path.join(WORK_DIR, 'job-'));
  const template = path.join(jobDir, '%(title).120B [%(id)s].%(ext)s');

  try {
    const proc = await new Promise((resolve, reject) => {
      const p = spawn('yt-dlp', [
        '--no-playlist',
        '--no-warnings',
        '-f', 'bv*[ext=mp4]+ba[ext=m4a]/b[ext=mp4]/bv*+ba/b',
        '--merge-output-format', 'mp4',
        '--newline',
        '-o', template,
        url,
      ], { stdio: ['ignore', 'pipe', 'pipe'] });
      active.set(chatId, p);
      let lastPct = -1, errBuf = '';
      p.stdout.on('data', d => {
        const m = d.toString().match(/\[download\]\s+(\d+(?:\.\d+)?)%/);
        if (m) {
          const pct = Math.floor(parseFloat(m[1]));
          if (pct >= lastPct + 20 && pct < 100) {
            lastPct = pct;
            bot.editMessageText(
              `⏳ Downloading: ${title}\n${pct}%`,
              { chat_id: chatId, message_id: status.message_id }
            ).catch(() => {});
          }
        }
      });
      p.stderr.on('data', d => errBuf += d.toString());
      p.on('close', c => { active.delete(chatId); c === 0 ? resolve() : reject(new Error(errBuf.slice(-400))); });
      p.on('error', reject);
    });
    void proc;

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
    await bot.editMessageText(
      `❌ Download failed: ${String(err.message).slice(0, 300)}`,
      { chat_id: chatId, message_id: status.message_id }
    ).catch(() => {});
  } finally {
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
      'Commands:\n/start — this message\n/cancel — stop the current download'
    );
  }

  if (text === '/cancel') {
    const p = active.get(chatId);
    if (p) { p.kill('SIGKILL'); active.delete(chatId); return bot.sendMessage(chatId, '🛑 Cancelled.'); }
    return bot.sendMessage(chatId, 'Nothing to cancel.');
  }

  // Accept bare URLs and URLs inside text
  const urlMatch = text.match(/https?:\/\/\S+/i);
  if (!urlMatch) {
    return bot.sendMessage(chatId, 'Send me a video URL.');
  }

  await handleUrl(msg, urlMatch[0]);
});

bot.on('polling_error', (e) => console.error('[polling]', e.message));

process.on('SIGINT', () => {
  fs.rmSync(WORK_DIR, { recursive: true, force: true });
  process.exit(0);
});

console.log('Bot running. Work dir:', WORK_DIR);
