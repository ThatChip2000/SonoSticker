import { createCipheriv, createHash, createHmac } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import makeWASocket, {
  DisconnectReason,
  fetchLatestBaileysVersion,
  getMediaKeys,
  jidNormalizedUser,
  prepareWAMessageMedia,
  useMultiFileAuthState,
} from '@whiskeysockets/baileys';
import { Boom } from '@hapi/boom';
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

class WhatsAppService {
  constructor() {
    this.sock = null;
    this.starting = false;
    this.manualLogout = false;
    this.reconnectTimer = null;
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

  async start() {
    if (this.starting || this.state.status === 'open') {
      return;
    }
    const token = ++this.sessionToken;
    this.starting = true;
    this.manualLogout = false;
    this.state.status = 'connecting';
    this.state.lastError = null;

    try {
      const { state, saveCreds } = await useMultiFileAuthState(authDir);
      const { version } = await fetchLatestBaileysVersion();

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
          try {
            this.state.qrDataUrl = await QRCode.toDataURL(qr, { width: 280, margin: 2 });
            this.state.status = 'qr';
            this.state.user = null;
          } catch (err) {
            this.state.lastError = `Error generando QR: ${err.message}`;
          }
        }

        if (connection === 'open') {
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
          const statusCode =
            lastDisconnect?.error instanceof Boom
              ? lastDisconnect.error.output?.statusCode
              : undefined;
          const isLoggedOut = statusCode === DisconnectReason.loggedOut;

          this.sock = null;
          this.state.status = 'disconnected';
          this.state.qrDataUrl = null;

          if (isLoggedOut) {
            this.state.user = null;
            await fs.rm(authDir, { recursive: true, force: true }).catch(() => {});
            if (!this.manualLogout) {
              this.state.lastError = 'Sesión cerrada desde el teléfono. Generando nuevo QR...';
              clearTimeout(this.reconnectTimer);
              this.reconnectTimer = setTimeout(() => {
                this.start().catch((err) => {
                  this.state.lastError = err.message;
                });
              }, 1500);
            } else {
              this.state.lastError = 'Sesión cerrada.';
            }
            return;
          }

          if (!this.manualLogout) {
            this.state.lastError = `Conexión cerrada (${statusCode ?? 'desconocido'}). Reconectando...`;
            clearTimeout(this.reconnectTimer);
            this.reconnectTimer = setTimeout(() => {
              this.start().catch((err) => {
                this.state.lastError = err.message;
              });
            }, 2000);
          }
        }
      });
    } catch (err) {
      if (token === this.sessionToken) {
        this.state.status = 'disconnected';
        this.state.lastError = err.message;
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

    await this.start();
    return this.getStatus();
  }
}

export const whatsappService = new WhatsAppService();
