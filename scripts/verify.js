import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import makeWASocket, {
  initAuthCreds,
  normalizeMessageContent,
  proto,
} from '@whiskeysockets/baileys';
import ffmpegPath from 'ffmpeg-static';
import pino from 'pino';
import {
  probeMedia,
  processImageAudioToSoundSticker,
  processVideoToSoundSticker,
} from '../src/media-processor.js';
import { createApp } from '../src/server.js';
import {
  buildSoundStickerMessage,
  hasNativeSoundStickerProto,
  patchWAProtoForSoundStickers,
  scanWireFields,
} from '../src/sound-sticker-proto.js';
import { computeSoundSha256, getWebpDurationMs, injectWebpExif } from '../src/webp-exif.js';
import {
  createAudioStreamingSidecar,
  invalidateWaVersionCache,
  resolveWaVersion,
} from '../src/whatsapp-service.js';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

const EMOJI_FREE_FILES = [
  'src/server.js',
  'src/whatsapp-service.js',
  'src/media-processor.js',
  'src/sound-sticker-proto.js',
  'src/poc.js',
  'public/index.html',
  'public/styles.css',
  'public/app.js',
  'scripts/build-releases.js',
  'scripts/verify.js',
  'README.md',
  'package.json',
];

async function collectJsFiles(dirRel) {
  const fullDir = path.join(rootDir, dirRel);
  const entries = await fs.readdir(fullDir, { withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.js'))
    .map((entry) => path.join(dirRel, entry.name));
}

async function checkSyntax() {
  const targets = [
    ...(await collectJsFiles('src')),
    ...(await collectJsFiles('public')),
    ...(await collectJsFiles('scripts')),
  ];
  for (const relPath of targets) {
    await execFileAsync(process.execPath, ['--check', path.join(rootDir, relPath)]);
  }
  console.log(`[OK] Sintaxis verificada (${targets.length} archivos .js)`);
}

async function checkZeroEmojis() {
  const emojiRe = /[\p{Extended_Pictographic}]/u;
  for (const relPath of EMOJI_FREE_FILES) {
    const content = await fs.readFile(path.join(rootDir, relPath), 'utf8');
    assert.equal(emojiRe.test(content), false, `Emoji inesperado detectado en ${relPath}`);
  }
  console.log(`[OK] Cero emojis verificado (${EMOJI_FREE_FILES.length} archivos)`);
}

async function checkProtobufExifAndSidecar(tmpDir) {
  patchWAProtoForSoundStickers();

  const nativeSupport = hasNativeSoundStickerProto();
  assert.deepEqual(nativeSupport, {
    hasNativeStickerAudio: true,
    hasNativeAudioSticker: true,
  });

  const mockSticker = {
    url: 'https://mmg.whatsapp.net/v/t62.15575-24/mock-sticker',
    fileSha256: Buffer.alloc(32, 1),
    fileEncSha256: Buffer.alloc(32, 2),
    mediaKey: Buffer.alloc(32, 3),
    mimetype: 'image/webp',
    width: 512,
    height: 512,
    fileLength: 12345,
  };
  const mockAudio = {
    url: 'https://mmg.whatsapp.net/v/t62.7114-24/mock-audio',
    fileSha256: Buffer.alloc(32, 4),
    fileEncSha256: Buffer.alloc(32, 5),
    mediaKey: Buffer.alloc(32, 6),
    mimetype: 'audio/ogg; codecs=opus',
    seconds: 3,
    ptt: false,
    fileLength: 6789,
  };

  const wrappedPayload = buildSoundStickerMessage(mockSticker, mockAudio, {
    isAnimated: true,
    wrapped: true,
  });
  assert.ok(wrappedPayload.audioStickerMessage, 'Falta audioStickerMessage en payload nativo');

  const encoded = proto.Message.encode(wrappedPayload).finish();
  const topFields = scanWireFields(encoded, 3);
  const tag134Entries = topFields.filter((f) => f.fieldNumber === 134);
  assert.equal(tag134Entries.length, 1, 'Debe existir exactamente un campo 134');

  const innerMsgEntries = (tag134Entries[0].nested || []).filter((f) => f.fieldNumber === 1);
  assert.equal(innerMsgEntries.length, 1, 'Debe existir exactamente un campo 1 dentro de 134');

  const stickerEntries = (innerMsgEntries[0].nested || []).filter((f) => f.fieldNumber === 26);
  assert.equal(stickerEntries.length, 1, 'Debe existir exactamente un stickerMessage (26)');

  const embeddedAudioEntries = (stickerEntries[0].nested || []).filter((f) => f.fieldNumber === 26);
  assert.equal(embeddedAudioEntries.length, 1, 'Debe existir exactamente un audioMessage (26) dentro de stickerMessage');

  const decoded = proto.Message.decode(encoded);
  const decodedAudio = decoded?.audioStickerMessage?.message?.stickerMessage?.audioMessage;
  assert.ok(decodedAudio, 'No se pudo decodificar stickerMessage.audioMessage');
  assert.equal(decodedAudio.seconds, 3);
  assert.equal(decodedAudio.mimetype, 'audio/ogg; codecs=opus');

  const unwrapped = normalizeMessageContent(wrappedPayload);
  assert.ok(unwrapped?.stickerMessage?.audioMessage, 'normalizeMessageContent no desenvuelve audioStickerMessage');

  const unwrappedPayload = buildSoundStickerMessage(mockSticker, mockAudio, {
    isAnimated: false,
    wrapped: false,
  });
  assert.ok(unwrappedPayload.stickerMessage?.audioMessage);
  assert.equal(unwrappedPayload.audioStickerMessage, undefined);

  const randomAudio = crypto.randomBytes(70 * 1024);
  const mediaKey = crypto.randomBytes(32);
  const sidecar = await createAudioStreamingSidecar(randomAudio, mediaKey);
  assert.ok(Buffer.isBuffer(sidecar), 'streamingSidecar debe devolver Buffer');
  assert.equal(sidecar.length, 20, 'Buffer de 70 KB debe producir sidecar de 20 bytes');

  const sampleWebpPath = path.join(tmpDir, 'sample-exif.webp');
  await execFileAsync(ffmpegPath, [
    '-y',
    '-f',
    'lavfi',
    '-i',
    'color=c=navy:s=512x512:d=1',
    '-vframes',
    '1',
    '-c:v',
    'libwebp',
    sampleWebpPath,
  ]);
  const rawWebp = await fs.readFile(sampleWebpPath);
  const soundSha = computeSoundSha256(randomAudio);
  assert.ok(soundSha, 'soundSha256 no debe ser nulo');
  const exifWebp = injectWebpExif(rawWebp, {
    packName: 'VerifyPack',
    packPublisher: 'VerifyAuthor',
    audioBuffer: randomAudio,
  });
  assert.equal(exifWebp.toString('ascii', 0, 4), 'RIFF');
  assert.equal(exifWebp.toString('ascii', 8, 12), 'WEBP');
  assert.ok(exifWebp.includes(Buffer.from('VP8X', 'ascii')));
  assert.ok(exifWebp.includes(Buffer.from('EXIF', 'ascii')));
  assert.ok(exifWebp.includes(Buffer.from(soundSha, 'ascii')));

  console.log('[OK] Protobuf nativo, normalizeMessageContent, EXIF y sidecar verificados');
}

async function probeAudioStreamFormat(audioPath) {
  let output = '';
  try {
    const res = await execFileAsync(ffmpegPath, ['-i', audioPath]);
    output = `${res.stdout || ''}\n${res.stderr || ''}`;
  } catch (err) {
    output = `${err.stdout || ''}\n${err.stderr || ''}`;
  }
  assert.match(output, /48000 Hz/, `Audio debe ser 48000 Hz: ${audioPath}`);
  assert.match(output, /\bmono\b/, `Audio debe ser mono: ${audioPath}`);
}

function assertValidOutputWebp(webpBuf, { expectAnimated }) {
  assert.equal(webpBuf.toString('ascii', 0, 4), 'RIFF');
  assert.equal(webpBuf.toString('ascii', 8, 12), 'WEBP');
  assert.ok(webpBuf.includes(Buffer.from('VP8X', 'ascii')), 'Falta chunk VP8X');
  assert.ok(webpBuf.includes(Buffer.from('EXIF', 'ascii')), 'Falta chunk EXIF');
  const durationMs = getWebpDurationMs(webpBuf);
  if (expectAnimated) {
    assert.ok(durationMs > 0, 'WebP animado debe tener duración > 0 ms');
  } else {
    assert.equal(durationMs, 0, 'WebP estático no debe tener chunks ANMF');
  }
}

async function generateSyntheticAssets(assetsDir) {
  const mp4Path = path.join(assetsDir, 'sample.mp4');
  const gifPath = path.join(assetsDir, 'sample.gif');
  const pngPath = path.join(assetsDir, 'sample.png');
  const wavPath = path.join(assetsDir, 'sample.wav');

  await Promise.all([
    execFileAsync(ffmpegPath, [
      '-y',
      '-f',
      'lavfi',
      '-i',
      'testsrc2=size=640x480:rate=24:duration=2',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:sample_rate=44100:duration=2',
      '-shortest',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      mp4Path,
    ]),
    execFileAsync(ffmpegPath, [
      '-y',
      '-f',
      'lavfi',
      '-i',
      'testsrc2=size=320x240:rate=12:duration=1.5',
      '-vf',
      'split[s0][s1];[s0]palettegen[p];[s1][p]paletteuse',
      gifPath,
    ]),
    execFileAsync(ffmpegPath, [
      '-y',
      '-f',
      'lavfi',
      '-i',
      'color=c=teal:s=600x400:d=1',
      '-vframes',
      '1',
      pngPath,
    ]),
    execFileAsync(ffmpegPath, [
      '-y',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=523:sample_rate=44100:duration=2',
      wavPath,
    ]),
  ]);

  return { mp4Path, gifPath, pngPath, wavPath };
}

async function checkFfmpegPipeline(tmpDir, assets) {
  const outVideoAudio = path.join(tmpDir, 'out-video-audio');
  const resVideoAudio = await processVideoToSoundSticker(assets.mp4Path, outVideoAudio, {
    startSec: 0,
    durationSec: 2,
    autoFitLimit: true,
  });
  assert.equal(resVideoAudio.withinLimit, true);
  assert.equal(resVideoAudio.hasAudio, true);
  assert.equal(resVideoAudio.isAnimated, true);
  assertValidOutputWebp(await fs.readFile(resVideoAudio.webpPath), { expectAnimated: true });
  const videoAudioProbe = await probeMedia(resVideoAudio.audioPath);
  assert.ok((videoAudioProbe.startSec ?? 0) >= 0, `PTS negativo detectado: ${videoAudioProbe.startSec}`);
  await probeAudioStreamFormat(resVideoAudio.audioPath);

  const outVideoMuted = path.join(tmpDir, 'out-video-muted');
  const resVideoMuted = await processVideoToSoundSticker(assets.mp4Path, outVideoMuted, {
    durationSec: 1.5,
    muteVideoAudio: true,
    autoFitLimit: true,
  });
  assert.equal(resVideoMuted.withinLimit, true);
  assert.equal(resVideoMuted.hasAudio, false);
  assert.equal(resVideoMuted.audioPath, null);
  assertValidOutputWebp(await fs.readFile(resVideoMuted.webpPath), { expectAnimated: true });

  const outGifAudio = path.join(tmpDir, 'out-gif-audio');
  const resGifAudio = await processVideoToSoundSticker(assets.gifPath, outGifAudio, {
    durationSec: 1.5,
    customAudioPath: assets.wavPath,
    autoFitLimit: true,
  });
  assert.equal(resGifAudio.withinLimit, true);
  assert.equal(resGifAudio.hasAudio, true);
  assertValidOutputWebp(await fs.readFile(resGifAudio.webpPath), { expectAnimated: true });
  const gifAudioProbe = await probeMedia(resGifAudio.audioPath);
  assert.ok((gifAudioProbe.startSec ?? 0) >= 0, `PTS negativo en GIF+audio: ${gifAudioProbe.startSec}`);
  await probeAudioStreamFormat(resGifAudio.audioPath);

  const outImgAudio = path.join(tmpDir, 'out-img-audio');
  const resImgAudio = await processImageAudioToSoundSticker(assets.pngPath, assets.wavPath, outImgAudio, {
    audioDurationSec: 1.5,
    autoFitLimit: true,
  });
  assert.equal(resImgAudio.withinLimit, true);
  assert.equal(resImgAudio.hasAudio, true);
  assert.equal(resImgAudio.isAnimated, false);
  assertValidOutputWebp(await fs.readFile(resImgAudio.webpPath), { expectAnimated: false });
  const imgAudioProbe = await probeMedia(resImgAudio.audioPath);
  assert.ok((imgAudioProbe.startSec ?? 0) >= 0, `PTS negativo en Imagen+audio: ${imgAudioProbe.startSec}`);
  await probeAudioStreamFormat(resImgAudio.audioPath);

  const outImgSilent = path.join(tmpDir, 'out-img-silent');
  const resImgSilent = await processImageAudioToSoundSticker(assets.pngPath, null, outImgSilent, {
    autoFitLimit: true,
  });
  assert.equal(resImgSilent.withinLimit, true);
  assert.equal(resImgSilent.hasAudio, false);
  assert.equal(resImgSilent.audioPath, null);
  assertValidOutputWebp(await fs.readFile(resImgSilent.webpPath), { expectAnimated: false });

  const outVideoFrameAudio = path.join(tmpDir, 'out-video-frame-audio');
  const resVideoFrameAudio = await processImageAudioToSoundSticker(
    assets.mp4Path,
    assets.wavPath,
    outVideoFrameAudio,
    {
      frameSec: 0.8,
      audioDurationSec: 1.5,
      autoFitLimit: true,
    }
  );
  assert.equal(resVideoFrameAudio.withinLimit, true);
  assert.equal(resVideoFrameAudio.hasAudio, true);
  assert.equal(resVideoFrameAudio.isAnimated, false);
  assertValidOutputWebp(await fs.readFile(resVideoFrameAudio.webpPath), { expectAnimated: false });
  const videoFrameAudioProbe = await probeMedia(resVideoFrameAudio.audioPath);
  assert.ok((videoFrameAudioProbe.startSec ?? 0) >= 0, `PTS negativo en VideoFrame+audio: ${videoFrameAudioProbe.startSec}`);
  await probeAudioStreamFormat(resVideoFrameAudio.audioPath);

  const outVideoFrameZero = path.join(tmpDir, 'out-video-frame-zero');
  const resVideoFrameZero = await processImageAudioToSoundSticker(
    assets.mp4Path,
    null,
    outVideoFrameZero,
    {
      frameSec: 0,
      autoFitLimit: true,
    }
  );
  assert.equal(resVideoFrameZero.withinLimit, true);
  assert.equal(resVideoFrameZero.hasAudio, false);
  assert.equal(resVideoFrameZero.isAnimated, false);
  assertValidOutputWebp(await fs.readFile(resVideoFrameZero.webpPath), { expectAnimated: false });

  console.log('[OK] Pipeline FFmpeg verificado (video, video mudo, GIF+audio, imagen+audio, imagen muda, video como fotograma estático)');
}

async function checkExpressHttp(assets) {
  const prevSkip = process.env.SKIP_WHATSAPP;
  process.env.SKIP_WHATSAPP = '1';

  const app = createApp();
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });

  try {
    const baseUrl = `http://127.0.0.1:${server.address().port}`;

    const homeRes = await fetch(`${baseUrl}/`);
    assert.equal(homeRes.status, 200);
    const homeHtml = await homeRes.text();
    assert.ok(homeHtml.includes('id="waErrorBanner"'), 'Falta waErrorBanner en index.html');
    assert.ok(homeHtml.includes('id="staticVideoPreview"'), 'Falta staticVideoPreview en index.html');

    const statusRes = await fetch(`${baseUrl}/api/status`);
    assert.equal(statusRes.status, 200);
    const statusJson = await statusRes.json();
    assert.equal(statusJson.skipped, true);
    assert.equal(Object.prototype.hasOwnProperty.call(statusJson, 'lastError'), true);

    const csrfRes = await fetch(`${baseUrl}/api/whatsapp/reconnect`, {
      method: 'POST',
      headers: { Origin: 'https://evil.example' },
    });
    assert.equal(csrfRes.status, 403, 'El guard de Origin debe bloquear origenes externos');

    const [pngBuf, wavBuf] = await Promise.all([
      fs.readFile(assets.pngPath),
      fs.readFile(assets.wavPath),
    ]);
    const form = new FormData();
    form.append('image', new Blob([pngBuf], { type: 'image/png' }), 'sample.png');
    form.append('audio', new Blob([wavBuf], { type: 'audio/wav' }), 'sample.wav');
    form.append('audioDurationSec', '1.5');
    form.append('autoFitLimit', 'true');

    const previewRes = await fetch(`${baseUrl}/api/preview/image-audio`, {
      method: 'POST',
      body: form,
    });
    assert.equal(previewRes.status, 200);
    const previewJson = await previewRes.json();
    assert.equal(previewJson.hasAudio, true);
    assert.equal(previewJson.withinLimit, true);

    const webpRes = await fetch(`${baseUrl}${previewJson.webpUrl}`);
    assert.equal(webpRes.status, 200);
    assert.match(webpRes.headers.get('content-type') || '', /^image\/webp/);
    const webpBytes = Buffer.from(await webpRes.arrayBuffer());
    assert.equal(webpBytes.toString('ascii', 0, 4), 'RIFF');

    const audioRes = await fetch(`${baseUrl}${previewJson.audioUrl}`);
    assert.equal(audioRes.status, 200);
    assert.match(audioRes.headers.get('content-type') || '', /^audio\/ogg/);
    const audioBytes = Buffer.from(await audioRes.arrayBuffer());
    assert.equal(audioBytes.toString('ascii', 0, 4), 'OggS');

    console.log('[OK] API Express, CSRF y endpoints de preview verificados');
  } finally {
    server.close();
    if (prevSkip === undefined) {
      delete process.env.SKIP_WHATSAPP;
    } else {
      process.env.SKIP_WHATSAPP = prevSkip;
    }
  }
}

async function checkLiveWhatsAppHandshake() {
  invalidateWaVersionCache();
  const first = await resolveWaVersion();
  assert.equal(first.source, 'wa-web', `Se esperaba source=wa-web, recibido: ${first.source}`);
  const second = await resolveWaVersion();
  assert.equal(second.source, 'wa-web-cache', `Se esperaba source=wa-web-cache, recibido: ${second.source}`);

  const handshake = await new Promise((resolve) => {
    const creds = initAuthCreds();
    const sock = makeWASocket({
      version: first.version,
      auth: { creds, keys: { get: async () => ({}), set: async () => {} } },
      logger: pino({ level: 'silent' }),
    });
    const timer = setTimeout(() => {
      try {
        sock.end();
      } catch {
        // Ignore cleanup timeout errors.
      }
      resolve({ status: 'timeout' });
    }, 10000);

    sock.ev.on('connection.update', ({ connection, lastDisconnect, qr }) => {
      if (qr) {
        clearTimeout(timer);
        try {
          sock.end();
        } catch {
          // Ignore cleanup errors.
        }
        resolve({ status: 'QR_OK', qrLen: qr.length });
      } else if (connection === 'close') {
        clearTimeout(timer);
        resolve({
          status: 'CLOSED',
          code: lastDisconnect?.error?.output?.statusCode,
          msg: lastDisconnect?.error?.message,
        });
      }
    });
  });

  assert.equal(
    handshake.status,
    'QR_OK',
    `Handshake en vivo con WhatsApp fallo: ${JSON.stringify(handshake)}`
  );
  console.log(`[OK] Handshake WhatsApp en vivo (${first.version.join('.')}) -> QR_OK`);
}

async function main() {
  const isLive = process.argv.includes('--live');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sonosticker-verify-'));

  try {
    await checkSyntax();
    await checkZeroEmojis();
    await checkProtobufExifAndSidecar(tmpDir);
    const assetsDir = path.join(tmpDir, 'assets');
    await fs.mkdir(assetsDir, { recursive: true });
    const assets = await generateSyntheticAssets(assetsDir);
    await checkFfmpegPipeline(tmpDir, assets);
    await checkExpressHttp(assets);

    if (isLive) {
      await checkLiveWhatsAppHandshake();
    }
    console.log('[OK] Todas las verificaciones pasaron.');
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

main().catch((err) => {
  console.error('[ERROR]', err);
  process.exit(1);
});
