import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import ffmpegPath from 'ffmpeg-static';
import { getWebpDurationMs, injectWebpExif } from './webp-exif.js';

const execFileAsync = promisify(execFile);

export const ANIMATED_LIMIT_BYTES = 500 * 1024;
export const STATIC_LIMIT_BYTES = 100 * 1024;
export const AUDIO_SAFE_LIMIT_BYTES = 512 * 1024;
const EXIF_RESERVE_BYTES = 1024;

function clamp(val, min, max, fallback) {
  const num = Number(val);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, num));
}

function parseBool(val, fallback = false) {
  if (typeof val === 'boolean') return val;
  if (typeof val === 'string') {
    const normalized = val.trim().toLowerCase();
    if (normalized === 'true' || normalized === '1' || normalized === 'on') return true;
    if (normalized === 'false' || normalized === '0' || normalized === 'off') return false;
  }
  return fallback;
}

async function runFfmpeg(args) {
  if (!ffmpegPath) {
    throw new Error('No se encontró el binario de ffmpeg-static.');
  }
  try {
    return await execFileAsync(ffmpegPath, args, { maxBuffer: 10 * 1024 * 1024 });
  } catch (err) {
    const detail = err.stderr ? err.stderr.split('\n').slice(-6).join('\n') : err.message;
    throw new Error(`Error al procesar multimedia con FFmpeg: ${detail}`);
  }
}

function buildSquareScaleFilter(fitMode, fps = null) {
  const fpsPrefix = fps ? `fps=${fps},` : '';
  if (fitMode === 'contain') {
    return `${fpsPrefix}scale=512:512:force_original_aspect_ratio=decrease:flags=lanczos,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=0x00000000,format=rgba`;
  }
  return `${fpsPrefix}scale=512:512:force_original_aspect_ratio=increase:flags=lanczos,crop=512:512,format=rgba`;
}

/**
 * Inspects a media file via FFmpeg stderr output to extract duration, start PTS, and streams.
 */
export async function probeMedia(filePath) {
  if (!ffmpegPath) {
    throw new Error('No se encontró el binario de ffmpeg-static.');
  }

  let output = '';
  try {
    const res = await execFileAsync(ffmpegPath, ['-i', filePath], { maxBuffer: 4 * 1024 * 1024 });
    output = `${res.stdout || ''}\n${res.stderr || ''}`;
  } catch (err) {
    // Running `ffmpeg -i <file>` without an output file intentionally exits with code 1.
    output = `${err.stdout || ''}\n${err.stderr || ''}`;
  }

  const durationMatch = output.match(/Duration:\s*(\d{2}):(\d{2}):(\d{2}(?:\.\d+)?)/);
  let durationSec = null;
  if (durationMatch) {
    const hours = Number(durationMatch[1]);
    const mins = Number(durationMatch[2]);
    const secs = Number(durationMatch[3]);
    durationSec = Number((hours * 3600 + mins * 60 + secs).toFixed(2));
  }

  const startMatch = output.match(/start:\s*([-0-9.]+)/);
  const startSec = startMatch ? Number(startMatch[1]) : null;

  const hasVideo = /Stream #\d+:\d+.*Video:/i.test(output);
  const hasAudio = /Stream #\d+:\d+.*Audio:/i.test(output);

  return { durationSec, startSec, hasVideo, hasAudio };
}

/**
 * Extracts and normalizes audio to a clean WhatsApp-compatible Ogg/Opus 48 kHz mono stream
 * with zeroed PTS timestamps, subtle edge fades, and stripped container metadata.
 */
async function encodeNormalizedOpusAudio(
  inputPath,
  audioPath,
  { startSec, durationSec, audioBitrateKbps, audioVolume, autoFitLimit, padToExactDuration = false }
) {
  let bitrate = audioBitrateKbps;
  const exactDurStr = durationSec.toFixed(3);
  const fadeOutDur = Math.min(0.08, Math.max(0.02, durationSec * 0.15));
  const fadeOutStart = Math.max(0.02, durationSec - fadeOutDur).toFixed(3);
  const fadeInDur = Math.min(0.02, durationSec * 0.1).toFixed(3);
  const padFilter = padToExactDuration ? `,apad=whole_dur=${exactDurStr}` : '';

  const encode = async (targetBitrate) => {
    await runFfmpeg([
      '-y',
      '-ss',
      String(startSec),
      '-i',
      inputPath,
      '-t',
      exactDurStr,
      '-map',
      '0:a:0',
      '-vn',
      '-sn',
      '-dn',
      '-map_metadata',
      '-1',
      '-map_chapters',
      '-1',
      '-af',
      `aresample=async=1:first_pts=0,asetpts=PTS-STARTPTS${padFilter},afade=t=in:d=${fadeInDur},afade=t=out:st=${fadeOutStart}:d=${fadeOutDur.toFixed(3)},volume=${audioVolume}`,
      '-c:a',
      'libopus',
      '-application',
      'audio',
      '-vbr',
      'on',
      '-ar',
      '48000',
      '-ac',
      '1',
      '-b:a',
      `${targetBitrate}k`,
      '-f',
      'ogg',
      audioPath,
    ]);
    return fs.stat(audioPath);
  };

  let audioStat = await encode(bitrate);

  if (autoFitLimit && audioStat.size > AUDIO_SAFE_LIMIT_BYTES) {
    for (let attempt = 0; attempt < 3 && audioStat.size > AUDIO_SAFE_LIMIT_BYTES; attempt++) {
      bitrate = Math.max(12, bitrate - 12);
      audioStat = await encode(bitrate);
    }
  }

  if (audioStat.size < 256) {
    throw new Error('No se pudo extraer una pista de audio válida para el tramo seleccionado.');
  }

  const audioProbe = await probeMedia(audioPath);
  return {
    audioSizeBytes: audioStat.size,
    durationSec: audioProbe.durationSec ?? durationSec,
    startSec: audioProbe.startSec,
    appliedAudioBitrateKbps: bitrate,
  };
}

function resolveTrimSegment(totalDurationSec, rawStart, rawDuration, fallbackDuration, label) {
  const startSec = clamp(rawStart, 0, 36000, 0);
  if (totalDurationSec != null && startSec >= totalDurationSec - 0.1) {
    throw new Error(
      `El segundo de inicio (${startSec}s) supera la duración del ${label} (${totalDurationSec}s).`
    );
  }
  let durationSec = clamp(rawDuration, 0.5, 10, fallbackDuration);
  if (totalDurationSec != null && totalDurationSec > startSec) {
    const remaining = Number((totalDurationSec - startSec).toFixed(2));
    if (remaining > 0) {
      durationSec = Math.min(durationSec, remaining);
    }
  }
  return { startSec, durationSec };
}

/**
 * Converts a trimmed video or animated GIF into a 512x512 animated WebP + optional Opus OGG pair.
 */
export async function processVideoToSoundSticker(inputPath, outputDir, options = {}) {
  const probe = await probeMedia(inputPath);
  if (!probe.hasVideo) {
    throw new Error('El archivo subido no contiene una pista de video o GIF válida.');
  }

  await fs.mkdir(outputDir, { recursive: true });

  const { startSec, durationSec } = resolveTrimSegment(
    probe.durationSec,
    options.startSec,
    options.durationSec,
    5,
    'video'
  );

  const fitMode = options.fitMode === 'contain' ? 'contain' : 'cover';
  let fps = Math.round(clamp(options.fps, 5, 24, 12));
  let webpQuality = Math.round(clamp(options.webpQuality, 10, 95, 55));
  const audioBitrateKbps = Math.round(clamp(options.audioBitrateKbps, 12, 96, 32));
  const audioVolume = clamp(options.audioVolume, 0.2, 2.0, 1.0);
  const autoFitLimit = parseBool(options.autoFitLimit, false);
  const muteVideoAudio = parseBool(options.muteVideoAudio, false);
  const customAudioPath = options.customAudioPath || null;

  const webpPath = path.join(outputDir, 'sticker.webp');
  const audioPath = path.join(outputDir, 'audio.ogg');

  const encodeAnimatedWebp = async (targetFps, targetQuality) => {
    const vf = buildSquareScaleFilter(fitMode, targetFps);
    const seekArgs = startSec > 0 ? ['-ss', String(startSec)] : [];
    await runFfmpeg([
      '-y',
      ...seekArgs,
      '-i',
      inputPath,
      '-t',
      String(durationSec),
      '-map',
      '0:v:0',
      '-an',
      '-sn',
      '-dn',
      '-map_metadata',
      '-1',
      '-map_chapters',
      '-1',
      '-fps_mode',
      'cfr',
      '-vf',
      vf,
      '-c:v',
      'libwebp',
      '-lossless',
      '0',
      '-compression_level',
      '4',
      '-q:v',
      String(targetQuality),
      '-loop',
      '0',
      '-preset',
      'default',
      webpPath,
    ]);
    const stat = await fs.stat(webpPath);
    return stat.size;
  };

  let webpSizeBytes = await encodeAnimatedWebp(fps, webpQuality);
  const animatedTargetBytes = ANIMATED_LIMIT_BYTES - EXIF_RESERVE_BYTES;

  if (autoFitLimit && webpSizeBytes >= animatedTargetBytes) {
    for (let attempt = 0; attempt < 4 && webpSizeBytes >= animatedTargetBytes; attempt++) {
      webpQuality = Math.max(15, webpQuality - 15);
      fps = Math.max(6, fps - 2);
      webpSizeBytes = await encodeAnimatedWebp(fps, webpQuality);
    }
  }

  const rawWebp = await fs.readFile(webpPath);
  const webpDurationMs = getWebpDurationMs(rawWebp);
  const syncedVideoDurationSec =
    webpDurationMs > 0 ? Number((webpDurationMs / 1000).toFixed(3)) : durationSec;

  let audioResult = null;
  let audioSource = 'none';

  if (customAudioPath) {
    const customProbe = await probeMedia(customAudioPath);
    if (!customProbe.hasAudio) {
      throw new Error('El archivo de audio seleccionado no contiene pista de audio.');
    }
    const customTrim = resolveTrimSegment(
      customProbe.durationSec,
      options.audioStartSec,
      options.audioDurationSec ?? syncedVideoDurationSec,
      syncedVideoDurationSec,
      'audio'
    );
    audioResult = await encodeNormalizedOpusAudio(customAudioPath, audioPath, {
      startSec: customTrim.startSec,
      durationSec: customTrim.durationSec,
      audioBitrateKbps,
      audioVolume,
      autoFitLimit,
    });
    audioSource = 'custom';
  } else if (probe.hasAudio && !muteVideoAudio) {
    audioResult = await encodeNormalizedOpusAudio(inputPath, audioPath, {
      startSec,
      durationSec: syncedVideoDurationSec,
      audioBitrateKbps,
      audioVolume,
      autoFitLimit,
      padToExactDuration: true,
    });
    audioSource = 'video';
  }

  const audioBuffer = audioResult ? await fs.readFile(audioPath) : null;
  const webpWithExif = injectWebpExif(rawWebp, {
    packName: options.packName,
    packPublisher: options.packPublisher,
    audioBuffer,
  });
  await fs.writeFile(webpPath, webpWithExif);
  webpSizeBytes = webpWithExif.length;

  return {
    webpPath,
    audioPath: audioResult ? audioPath : null,
    hasAudio: Boolean(audioResult),
    webpSizeBytes,
    audioSizeBytes: audioResult?.audioSizeBytes ?? 0,
    durationSec: audioResult?.durationSec ?? durationSec,
    isAnimated: true,
    limitBytes: ANIMATED_LIMIT_BYTES,
    withinLimit: webpSizeBytes < ANIMATED_LIMIT_BYTES,
    appliedSettings: {
      fps,
      webpQuality,
      audioBitrateKbps: audioResult ? audioResult.appliedAudioBitrateKbps : null,
      fitMode,
      audioSource,
    },
  };
}

/**
 * Converts a static image (512x512 WebP) with an optional trimmed audio track (Opus OGG).
 */
export async function processImageAudioToSoundSticker(imagePath, audioSourcePath, outputDir, options = {}) {
  await fs.mkdir(outputDir, { recursive: true });

  const fitMode = options.fitMode === 'cover' ? 'cover' : 'contain';
  const requestedFrameSec = clamp(options.frameSec, 0, 36000, 0);
  const initialWebpQuality = Math.round(clamp(options.webpQuality, 10, 95, 75));
  const audioBitrateKbps = Math.round(clamp(options.audioBitrateKbps, 12, 96, 32));
  const audioVolume = clamp(options.audioVolume, 0.2, 2.0, 1.0);
  const autoFitLimit = parseBool(options.autoFitLimit, false);

  const webpPath = path.join(outputDir, 'sticker.webp');
  const audioPath = path.join(outputDir, 'audio.ogg');

  const encodeStaticWebp = async (targetQuality, seekSec = 0) => {
    const vf = buildSquareScaleFilter(fitMode, null);
    const seekArgs = seekSec > 0 ? ['-ss', String(seekSec)] : [];
    await runFfmpeg([
      '-y',
      ...seekArgs,
      '-i',
      imagePath,
      '-map',
      '0:v:0',
      '-map_metadata',
      '-1',
      '-vframes',
      '1',
      '-vf',
      vf,
      '-c:v',
      'libwebp',
      '-lossless',
      '0',
      '-compression_level',
      '6',
      '-q:v',
      String(targetQuality),
      webpPath,
    ]);
    const stat = await fs.stat(webpPath);
    return stat.size;
  };

  const encodeWebpTask = async () => {
    let quality = initialWebpQuality;
    let effectiveFrameSec = 0;

    if (requestedFrameSec > 0) {
      const inputProbe = await probeMedia(imagePath);
      if (inputProbe.durationSec != null && inputProbe.durationSec > 0.1) {
        effectiveFrameSec = Math.min(
          requestedFrameSec,
          Math.max(0, Number((inputProbe.durationSec - 0.05).toFixed(3)))
        );
      }
    }

    let sizeBytes = 0;
    try {
      sizeBytes = await encodeStaticWebp(quality, effectiveFrameSec);
    } catch (err) {
      if (effectiveFrameSec <= 0) throw err;
      effectiveFrameSec = 0;
      sizeBytes = await encodeStaticWebp(quality, 0);
    }

    if (sizeBytes === 0 && effectiveFrameSec > 0) {
      effectiveFrameSec = 0;
      sizeBytes = await encodeStaticWebp(quality, 0);
    }

    const staticTargetBytes = STATIC_LIMIT_BYTES - EXIF_RESERVE_BYTES;

    if (autoFitLimit && sizeBytes >= staticTargetBytes) {
      for (let attempt = 0; attempt < 4 && sizeBytes >= staticTargetBytes; attempt++) {
        quality = Math.max(15, quality - 15);
        sizeBytes = await encodeStaticWebp(quality, effectiveFrameSec);
      }
    }
    return quality;
  };

  const encodeAudioTask = async () => {
    if (!audioSourcePath) return null;
    const audioProbeInput = await probeMedia(audioSourcePath);
    if (!audioProbeInput.hasAudio) {
      throw new Error('El archivo seleccionado no contiene pista de audio.');
    }
    const audioTrim = resolveTrimSegment(
      audioProbeInput.durationSec,
      options.audioStartSec,
      options.audioDurationSec,
      5,
      'audio'
    );
    return encodeNormalizedOpusAudio(audioSourcePath, audioPath, {
      startSec: audioTrim.startSec,
      durationSec: audioTrim.durationSec,
      audioBitrateKbps,
      audioVolume,
      autoFitLimit,
    });
  };

  const [appliedWebpQuality, audioResult] = await Promise.all([encodeWebpTask(), encodeAudioTask()]);

  const audioBuffer = audioResult ? await fs.readFile(audioPath) : null;
  const rawWebp = await fs.readFile(webpPath);
  const webpWithExif = injectWebpExif(rawWebp, {
    packName: options.packName,
    packPublisher: options.packPublisher,
    audioBuffer,
  });
  await fs.writeFile(webpPath, webpWithExif);
  const webpSizeBytes = webpWithExif.length;

  return {
    webpPath,
    audioPath: audioResult ? audioPath : null,
    hasAudio: Boolean(audioResult),
    webpSizeBytes,
    audioSizeBytes: audioResult?.audioSizeBytes ?? 0,
    durationSec: audioResult?.durationSec ?? 0,
    isAnimated: false,
    limitBytes: STATIC_LIMIT_BYTES,
    withinLimit: webpSizeBytes < STATIC_LIMIT_BYTES,
    appliedSettings: {
      webpQuality: appliedWebpQuality,
      audioBitrateKbps: audioResult ? audioResult.appliedAudioBitrateKbps : null,
      fitMode,
      audioSource: audioResult ? 'custom' : 'none',
    },
  };
}
