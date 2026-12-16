import { createCipheriv, createHash, createHmac } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import makeWASocket, {
  DEFAULT_CONNECTION_CONFIG,
  DisconnectReason,
  fetchLatestBaileysVersion,
  fetchLatestWaWebVersion,
  getMediaKeys,
  jidNormalizedUser,
  prepareWAMessageMedia,
  useMultiFileAuthState,
} from '@whiskeysockets/baileys';
import pino from 'pino';
import QRCode from 'qrcode';
import {
  buildSoundStickerMessage,
  patchWAProtoForSoundStickers,
} from './sound-sticker-proto.js';
import { injectWebpExif } from './webp-exif.js';

patchWAProtoForSoundStickers();

const SIDECAR_CHUNK_BYTES = 64 * 1024;

/**
 * Computes WhatsApp's streamingSidecar (10-byte HMAC-SHA256 per 64 KB encrypted chunk)
 * for an uploaded audio buffer so WhatsApp Web can stream and play the sound sticker.
 */
export async function createAudioStreamingSidecar(audioBuffer, mediaKey, fileEncSha256) {
  if (!audioBuffer || !mediaKey) return null;
  const { iv, cipherKey, macKey } = await getMediaKeys(mediaKey, 'audio');
  const cipher = createCipheriv('aes-256-cbc', cipherKey, iv);
  const enc = Buffer.concat([cipher.update(audioBuffer), cipher.final()]);
  const mac = createHmac('sha256', macKey).update(iv).update(enc).digest().subarray(0, 10);
  const encrypted = Buffer.concat([enc, mac]);

  if (fileEncSha256) {
    const computedEncHash = createHash('sha256').update(encrypted).digest();
    if (!computedEncHash.equals(Buffer.from(fileEncSha256))) {
      return null;
    }
  }

  const parts = [];
  for (let start = 0; start < encrypted.length; start += SIDECAR_CHUNK_BYTES) {
    const prev = start === 0 ? iv : encrypted.subarray(start - 16, start);
    const chunk = encrypted.subarray(start, start + SIDECAR_CHUNK_BYTES);
    parts.push(createHmac('sha256', macKey).update(prev).update(chunk).digest().subarray(0, 10));
  }
  return Buffer.concat(parts);
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const authDir = path.join(rootDir, 'auth_info');

const WA_VERSION_FETCH_TIMEOUT_MS = 8000;
const WA_VERSION_CACHE_TTL_MS = 30 * 60 * 1000;
const RECONNECT_BASE_DELAY_MS = 2000;
const RECONNECT_MAX_DELAY_MS = 30000;

let cachedWaVersion = null;

/**
 * Clears the cached live WhatsApp Web version so the next attempt re-fetches from WA Web.
 */
export function invalidateWaVersionCache() {
  cachedWaVersion = null;
}

async function withTimeout(promise, ms) {
  let timer = null;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Timeout after ${ms}ms`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Resolves the latest live WhatsApp Web client revision with short-lived caching and multi-tier fallback.
 */
export async function resolveWaVersion({ forceRefresh = false } = {}) {
  if (
    !forceRefresh &&
    cachedWaVersion &&
    Date.now() - cachedWaVersion.fetchedAt < WA_VERSION_CACHE_TTL_MS
  ) {
    return { version: cachedWaVersion.version, source: 'wa-web-cache' };
  }

  try {
    const waWeb = await fetchLatestWaWebVersion({
      signal: AbortSignal.timeout(WA_VERSION_FETCH_TIMEOUT_MS),
    });
    if (waWeb?.isLatest && Array.isArray(waWeb.version)) {
      cachedWaVersion = { version: waWeb.version, fetchedAt: Date.now() };
      return { version: waWeb.version, source: 'wa-web' };
    }
  } catch {
    // Fall back to Baileys' repository version if WhatsApp Web is unreachable.
  }

  try {
    const fallback = await withTimeout(fetchLatestBaileysVersion(), WA_VERSION_FETCH_TIMEOUT_MS);
    if (fallback?.isLatest && Array.isArray(fallback.version)) {
      return { version: fallback.version, source: 'baileys-fallback' };
    }
  } catch {
    // Fall back to Baileys' bundled default version when offline.
  }

  return { version: DEFAULT_CONNECTION_CONFIG.version, source: 'baileys-bundled' };
}

class WhatsAppService {
  constructor() {
    this.sock = null;
    this.starting = false;
    this.manualLogout = false;
    this.reconnectTimer = null;
    this.reconnectAttempts = 0;
    this.sessionToken = 0;
    this.state = {
      status: 'disconnected',
      qrDataUrl: null,
      user: null,
      lastError: null,
    };
  }

  getStatus() {
    return {
      status: this.state.status,
      qrDataUrl: this.state.qrDataUrl,
      user: this.state.user,
      lastError: this.state.lastError,
    };
  }

  scheduleReconnect(delayMs) {
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => {
      this.start().catch((err) => {
        this.state.lastError = err.message;
      });
    }, delayMs);
  }

  async start({ resetError = false, resetBackoff = false } = {}) {
    if (resetBackoff) {
      this.reconnectAttempts = 0;
      clearTimeout(this.reconnectTimer);
    }
    if (resetError) {
      this.state.lastError = null;
    }

    if (this.starting || this.state.status === 'open') {
      return;
    }
    const token = ++this.sessionToken;
    this.starting = true;
    this.manualLogout = false;
    this.state.status = 'connecting';

    try {
      const { state, saveCreds } = await useMultiFileAuthState(authDir);
      const { version, source } = await resolveWaVersion();
      console.log(`[WA] Usando versión WA Web ${version.join('.')} (${source})`);

      if (token !== this.sessionToken || this.manualLogout) {
        return;
      }

      const sock = makeWASocket({
        version,
        auth: state,
        logger: pino({ level: 'silent' }),
      });

      this.sock = sock;

      sock.ev.on('creds.update', saveCreds);

      sock.ev.on('connection.update', async ({ connection, lastDisconnect, qr }) => {
        if (this.sock !== sock) return;

        if (qr) {
          this.reconnectAttempts = 0;
          this.state.lastError = null;
          try {
            this.state.qrDataUrl = await QRCode.toDataURL(qr, { width: 280, margin: 2 });
            this.state.status = 'qr';
            this.state.user = null;
          } catch (err) {
            this.state.lastError = `Error generando QR: ${err.message}`;
          }
        }

        if (connection === 'open') {
          this.reconnectAttempts = 0;
          const phoneJid = sock.user?.id ? jidNormalizedUser(sock.user.id) : null;
          const lidJid = sock.user?.lid ? jidNormalizedUser(sock.user.lid) : null;
          this.state.status = 'open';
          this.state.qrDataUrl = null;
          this.state.lastError = null;
          this.state.user = {
            name: sock.user?.name || 'Mi cuenta',
            phoneJid,
            lidJid,
            defaultSelfJid: lidJid || phoneJid,
          };
          console.log(`[WA] WhatsApp conectado como ${this.state.user.name} (${this.state.user.defaultSelfJid})`);
        }

        if (connection === 'close') {
          const statusCode = lastDisconnect?.error?.output?.statusCode;
          const errorMessage = lastDisconnect?.error?.message || '';
          const isLoggedOut = statusCode === DisconnectReason.loggedOut;
          const isBadSession = statusCode === DisconnectReason.badSession;
          const isRestartRequired = statusCode === DisconnectReason.restartRequired;

          console.warn(
            `[WA] Conexión cerrada (código: ${statusCode ?? 'desconocido'}${errorMessage ? `, ${errorMessage}` : ''})`
          );

          if (statusCode === 405) {
            invalidateWaVersionCache();
          }

          this.sock = null;
          this.state.status = 'disconnected';
          this.state.qrDataUrl = null;

          if (isLoggedOut || isBadSession) {
            this.state.user = null;
            this.reconnectAttempts = 0;
            await fs.rm(authDir, { recursive: true, force: true }).catch(() => {});
            if (!this.manualLogout) {
              this.state.lastError = isLoggedOut
                ? 'Sesión cerrada desde el teléfono. Generando nuevo QR...'
                : 'Sesión local dañada (500). Limpiando credenciales y generando nuevo QR...';
              this.scheduleReconnect(1500);
            } else {
              this.state.lastError = 'Sesión cerrada.';
            }
            return;
          }

          if (!this.manualLogout) {
            if (isRestartRequired) {
              this.state.lastError = 'Reiniciando conexión tras vinculación...';
              this.scheduleReconnect(1000);
              return;
            }

            this.reconnectAttempts += 1;
            const delayMs = Math.min(
              RECONNECT_MAX_DELAY_MS,
              RECONNECT_BASE_DELAY_MS * Math.pow(2, this.reconnectAttempts - 1)
            );
            const delaySec = Math.round(delayMs / 1000);
            this.state.lastError =
              statusCode === 405
                ? `WhatsApp rechazó la conexión (405). Reintentando en ${delaySec} s... Si persiste, prueba "Reiniciar sesión".`
                : `Conexión cerrada (${statusCode ?? 'desconocido'}). Reintentando en ${delaySec} s...`;
            this.scheduleReconnect(delayMs);
          }
        }
      });
    } catch (err) {
      if (token === this.sessionToken) {
        this.state.status = 'disconnected';
        console.warn('[WA] Error iniciando conexión:', err?.message || err);
        if (!this.manualLogout) {
          if (err?.name === 'AuthFileCorruptError') {
            this.state.user = null;
            this.reconnectAttempts = 0;
            await fs.rm(authDir, { recursive: true, force: true }).catch(() => {});
            this.state.lastError =
              'Archivo de sesión local corrupto. Limpiando credenciales y generando nuevo QR...';
            this.scheduleReconnect(1500);
          } else {
            this.reconnectAttempts += 1;
            const delayMs = Math.min(
              RECONNECT_MAX_DELAY_MS,
              RECONNECT_BASE_DELAY_MS * Math.pow(2, this.reconnectAttempts - 1)
            );
            const delaySec = Math.round(delayMs / 1000);
            this.state.lastError = `Error iniciando WhatsApp (${err?.message || 'sin conexión'}). Reintentando en ${delaySec} s...`;
            this.scheduleReconnect(delayMs);
          }
        } else {
          this.state.lastError = err?.message || 'Sesión cerrada.';
        }
      }
    } finally {
      if (token === this.sessionToken) {
        this.starting = false;
      }
    }
  }

  resolveTargetJid(recipient) {
    if (!recipient || typeof recipient !== 'string' || recipient.trim() === '') {
      const selfJid = this.state.user?.defaultSelfJid;
      if (!selfJid) {
        throw new Error('No se pudo determinar tu chat propio. Verifica la conexión de WhatsApp.');
      }
      return selfJid;
    }

    const trimmed = recipient.trim();
    if (trimmed.includes('@')) {
      return trimmed;
    }

    const digits = trimmed.replace(/\D/g, '');
    if (digits.length < 7) {
      throw new Error('Número de teléfono inválido. Incluye código de país (ej. 56912345678).');
    }
    return `${digits}@s.whatsapp.net`;
  }

  async sendSoundSticker({ recipient, webpPath, audioPath, isAnimated, seconds, packName, packPublisher }) {
    if (!this.sock || this.state.status !== 'open') {
      throw new Error('WhatsApp no está conectado. Escanea el QR primero.');
    }

    const targetJid = this.resolveTargetJid(recipient);
    let webpBuffer = await fs.readFile(webpPath);
    const audioBuffer = audioPath ? await fs.readFile(audioPath) : null;

    if (packName !== undefined || packPublisher !== undefined) {
      webpBuffer = injectWebpExif(webpBuffer, {
        packName,
        packPublisher,
        audioBuffer,
      });
    }

    if (!audioBuffer) {
      const stickerMedia = await prepareWAMessageMedia(
        { sticker: webpBuffer, isAnimated: Boolean(isAnimated) },
        { upload: this.sock.waUploadToServer }
      );
      const payload = {
        stickerMessage: {
          ...stickerMedia.stickerMessage,
          mimetype: stickerMedia.stickerMessage?.mimetype || 'image/webp',
          width: stickerMedia.stickerMessage?.width || 512,
          height: stickerMedia.stickerMessage?.height || 512,
          isAnimated: Boolean(isAnimated),
        },
      };
      const messageId = await this.sock.relayMessage(targetJid, payload, {});
      return { messageId, targetJid };
    }

    const roundedSeconds = Math.max(1, Math.ceil(Number(seconds) || 2));

    const [stickerMedia, audioMedia] = await Promise.all([
      prepareWAMessageMedia(
        { sticker: webpBuffer, isAnimated: Boolean(isAnimated) },
        { upload: this.sock.waUploadToServer }
      ),
      prepareWAMessageMedia(
        {
          audio: audioBuffer,
          mimetype: 'audio/ogg; codecs=opus',
          seconds: roundedSeconds,
          ptt: false,
        },
        { upload: this.sock.waUploadToServer }
      ),
    ]);

    const audioMsg = audioMedia.audioMessage;
    if (audioMsg?.mediaKey) {
      const sidecar = await createAudioStreamingSidecar(
        audioBuffer,
        audioMsg.mediaKey,
        audioMsg.fileEncSha256
      );
      if (sidecar) {
        audioMsg.streamingSidecar = sidecar;
      }
    }

    const payload = buildSoundStickerMessage(
      stickerMedia.stickerMessage,
      audioMsg,
      { isAnimated: Boolean(isAnimated), wrapped: true }
    );

    const messageId = await this.sock.relayMessage(targetJid, payload, {});
    return { messageId, targetJid };
  }

  async logout() {
    this.manualLogout = true;
    this.sessionToken++;
    this.starting = false;
    this.reconnectAttempts = 0;
    clearTimeout(this.reconnectTimer);

    if (this.sock) {
      try {
        await this.sock.logout();
      } catch {
        // Ignore errors if socket is already closed.
      }
      try {
        this.sock.end(undefined);
      } catch {
        // Ignore cleanup errors.
      }
      this.sock = null;
    }

    await fs.rm(authDir, { recursive: true, force: true });
    this.state = {
      status: 'disconnected',
      qrDataUrl: null,
      user: null,
      lastError: null,
    };

    await this.start({ resetError: true, resetBackoff: true });
    return this.getStatus();
  }
}

export const whatsappService = new WhatsAppService();
