import crypto from 'node:crypto';

const EXIF_HEADER_PREFIX = Buffer.from([
  0x49, 0x49, 0x2a, 0x00, // Little-endian TIFF ("II", 42)
  0x08, 0x00, 0x00, 0x00, // Offset to first IFD (8)
  0x01, 0x00,             // Number of directory entries (1)
  0x41, 0x57,             // Tag 0x5741 ("WA" WhatsApp sticker metadata)
  0x07, 0x00,             // Type 7 (UNDEFINED)
]);

const EXIF_HEADER_OFFSET = Buffer.from([0x16, 0x00, 0x00, 0x00]); // Data offset = 22

const VP8X_FLAG_EXIF = 0x08;
const VP8X_FLAG_ALPHA = 0x10;

function padChunk(fourcc, payload) {
  const header = Buffer.alloc(8);
  header.write(fourcc, 0, 4, 'ascii');
  header.writeUInt32LE(payload.length, 4);
  if (payload.length % 2 === 1) {
    return Buffer.concat([header, payload, Buffer.from([0])]);
  }
  return Buffer.concat([header, payload]);
}

function parseSimpleDimensions(chunks) {
  let width = 512;
  let height = 512;
  let hasAlpha = false;

  for (const chunk of chunks) {
    if (chunk.fourcc === 'ALPH') {
      hasAlpha = true;
    } else if (chunk.fourcc === 'VP8L' && chunk.payload.length >= 5 && chunk.payload[0] === 0x2f) {
      const bits = chunk.payload.readUInt32LE(1);
      width = (bits & 0x3fff) + 1;
      height = ((bits >>> 14) & 0x3fff) + 1;
      if (((bits >>> 28) & 1) === 1) {
        hasAlpha = true;
      }
    } else if (
      chunk.fourcc === 'VP8 ' &&
      chunk.payload.length >= 10 &&
      chunk.payload[3] === 0x9d &&
      chunk.payload[4] === 0x01 &&
      chunk.payload[5] === 0x2a
    ) {
      width = chunk.payload.readUInt16LE(6) & 0x3fff;
      height = chunk.payload.readUInt16LE(8) & 0x3fff;
    }
  }

  return { width, height, hasAlpha };
}

function buildVp8xChunk(width, height, hasAlpha) {
  const payload = Buffer.alloc(10);
  payload[0] = VP8X_FLAG_EXIF | (hasAlpha ? VP8X_FLAG_ALPHA : 0);
  const w = Math.max(0, width - 1);
  const h = Math.max(0, height - 1);
  payload[4] = w & 0xff;
  payload[5] = (w >>> 8) & 0xff;
  payload[6] = (w >>> 16) & 0xff;
  payload[7] = h & 0xff;
  payload[8] = (h >>> 8) & 0xff;
  payload[9] = (h >>> 16) & 0xff;
  return { fourcc: 'VP8X', payload };
}

/**
 * Builds the binary TIFF/EXIF payload carrying WhatsApp's sticker metadata JSON.
 */
export function buildWhatsAppExifPayload({
  packId = 'com.sonosticker.app',
  packName = 'SonoSticker',
  packPublisher = 'SonoSticker',
  emojis = null,
  soundSha256 = null,
} = {}) {
  const cleanName = String(packName ?? '').trim().slice(0, 64) || 'SonoSticker';
  const cleanPublisher = String(packPublisher ?? '').trim().slice(0, 64) || 'SonoSticker';

  const metadata = {
    'sticker-pack-id': packId,
    'sticker-pack-name': cleanName,
    'sticker-pack-publisher': cleanPublisher,
    emojis: Array.isArray(emojis) && emojis.length > 0 ? emojis : [soundSha256 ? '🔊' : '✨'],
  };

  if (soundSha256) {
    metadata['sound-sha256'] = soundSha256;
  }

  const jsonBytes = Buffer.from(JSON.stringify(metadata), 'utf8');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32LE(jsonBytes.length, 0);

  return Buffer.concat([EXIF_HEADER_PREFIX, lenBuf, EXIF_HEADER_OFFSET, jsonBytes]);
}

/**
 * Computes the base64 SHA-256 hash of an unencrypted audio buffer for `sound-sha256`.
 */
export function computeSoundSha256(audioBuffer) {
  if (!audioBuffer || audioBuffer.length === 0) return null;
  return crypto.createHash('sha256').update(audioBuffer).digest('base64');
}

/**
 * Reads the exact total duration (in milliseconds) of an animated WebP by summing
 * the 24-bit duration field of every ANMF chunk. Returns 0 for static WebPs.
 */
export function getWebpDurationMs(webpBuffer) {
  if (
    !Buffer.isBuffer(webpBuffer) ||
    webpBuffer.length < 12 ||
    webpBuffer.toString('ascii', 0, 4) !== 'RIFF' ||
    webpBuffer.toString('ascii', 8, 12) !== 'WEBP'
  ) {
    return 0;
  }

  let totalMs = 0;
  let offset = 12;
  while (offset + 8 <= webpBuffer.length) {
    const fourcc = webpBuffer.toString('ascii', offset, offset + 4);
    const size = webpBuffer.readUInt32LE(offset + 4);
    const dataStart = offset + 8;

    if (fourcc === 'ANMF' && size >= 16 && dataStart + 15 <= webpBuffer.length) {
      const frameMs =
        webpBuffer[dataStart + 12] |
        (webpBuffer[dataStart + 13] << 8) |
        (webpBuffer[dataStart + 14] << 16);
      totalMs += frameMs;
    }

    offset = dataStart + size + (size % 2);
  }

  return totalMs;
}

/**
 * Injects or replaces the WhatsApp EXIF metadata chunk inside a WebP buffer (static or animated).
 */
export function injectWebpExif(webpBuffer, options = {}) {
  if (
    !Buffer.isBuffer(webpBuffer) ||
    webpBuffer.length < 12 ||
    webpBuffer.toString('ascii', 0, 4) !== 'RIFF' ||
    webpBuffer.toString('ascii', 8, 12) !== 'WEBP'
  ) {
    throw new Error('El buffer proporcionado no es un archivo WebP válido.');
  }

  const chunks = [];
  let offset = 12;
  while (offset + 8 <= webpBuffer.length) {
    const fourcc = webpBuffer.toString('ascii', offset, offset + 4);
    const size = webpBuffer.readUInt32LE(offset + 4);
    const dataStart = offset + 8;
    const dataEnd = Math.min(webpBuffer.length, dataStart + size);

    if (fourcc !== 'EXIF') {
      chunks.push({
        fourcc,
        payload: Buffer.from(webpBuffer.subarray(dataStart, dataEnd)),
      });
    }

    offset = dataStart + size + (size % 2);
  }

  const vp8xChunk = chunks.find((c) => c.fourcc === 'VP8X');
  if (vp8xChunk && vp8xChunk.payload.length >= 1) {
    vp8xChunk.payload[0] |= VP8X_FLAG_EXIF;
  } else {
    const { width, height, hasAlpha } = parseSimpleDimensions(chunks);
    chunks.unshift(buildVp8xChunk(width, height, hasAlpha));
  }

  const soundSha256 =
    options.soundSha256 || (options.audioBuffer ? computeSoundSha256(options.audioBuffer) : null);
  const exifPayload = buildWhatsAppExifPayload({ ...options, soundSha256 });
  chunks.push({ fourcc: 'EXIF', payload: exifPayload });

  const serializedChunks = chunks.map((c) => padChunk(c.fourcc, c.payload));
  const bodySize = serializedChunks.reduce((sum, buf) => sum + buf.length, 0);

  const riffHeader = Buffer.alloc(12);
  riffHeader.write('RIFF', 0, 4, 'ascii');
  riffHeader.writeUInt32LE(4 + bodySize, 4);
  riffHeader.write('WEBP', 8, 4, 'ascii');

  return Buffer.concat([riffHeader, ...serializedChunks]);
}
