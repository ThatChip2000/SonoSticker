# SonoSticker

App web local para crear, recortar, comprimir y enviar **Stickers con Audio (Sound Stickers)** nativos de WhatsApp directamente desde tu PC.

![Vista previa de SonoSticker](docs/preview.png)

---

## Descarga (Releases)

Puedes descargar cualquiera de las dos versiones en la sección de [Releases](https://github.com/ThatChip2000/SonoSticker/releases/latest):

| Versión | Qué incluye | Cómo se usa | Ideal si... |
| :--- | :--- | :--- | :--- |
| **Portable** (`SonoSticker-v1.3.0-Windows-Portable.zip`) | Código + `node.exe` portable + `node_modules` + `ffmpeg.exe` (~73 MB) | Descomprimir y hacer doble clic en `Abrir SonoSticker.bat` | No quieres instalar Node.js ni nada en Windows, ni usar permisos de Administrador |
| **Ligera / No portable** (`SonoSticker-v1.3.0-Windows-Ligero.zip` o clonar el repo) | Solo el código fuente (~56 KB) | Doble clic en `Abrir SonoSticker.bat` (pregunta si deseas instalar Node.js LTS si falta e instala dependencias la primera vez) | Ya tienes Node.js 20+ o prefieres la descarga mínima |

---

## Qué puedes hacer

- **Video / GIF a Sticker animado (hasta 5 s / `< 500 KB`):**
  - Sube un video (`.mp4`, `.mov`, `.webm`, `.mkv`, `.avi`) o un **`.gif` animado** y recorta el tramo exacto con reproductor y loop en vivo.
  - Agrega un **audio personalizado opcional** (`.mp3`, `.wav`, `.ogg`, `.m4a` o incluso otro video) para ponerle sonido a un GIF o reemplazar el audio original de un video, o quita el sonido para crear un sticker animado normal.
  - Ajusta encuadre `512x512` (*Cover* o *Contain* con transparencia), **FPS**, **calidad WebP**, **bitrate de audio Opus** y **volumen**, con auto-compresión opcional para no superar el límite de WhatsApp.
- **Imagen estática + Audio (hasta 10 s / `< 100 KB`):**
  - Combina una imagen (`.png` con transparencia, `.jpg`, `.webp`) o un **video (toma un fotograma)** con cualquier archivo de audio (`.mp3`, `.wav`, `.ogg`, `.m4a`) o video para extraerle solo el sonido; si no agregas audio, genera un sticker estático normal.
  - Recorta el fragmento exacto, previsualiza el sticker real en una burbuja de WhatsApp y escucha el `.ogg` antes de enviarlo.
- **Firma del sticker y compatibilidad Web:**
  - Personaliza opcionalmente el **Nombre del pack** y **Autor / Firma** incrustados en el EXIF del `.webp` (junto con `sound-sha256`).
  - Codifica audio Opus a **48 kHz** con duración sincronizada al `.webp` y envío nativo (`audioStickerMessage` tag `134` + `streamingSidecar`) compatible con WhatsApp Web, Android e iOS.
- **Envío directo al chat:**
  - Envíalo a tu propio chat (*"Tú"*) para guardarlo en favoritos o a otro número, y descarga el `.webp` y `.ogg` si los quieres conservar.

---

## Inicio rápido

### Windows (Versión Portable)
1. Descarga `SonoSticker-v1.3.0-Windows-Portable.zip` desde [Releases](https://github.com/ThatChip2000/SonoSticker/releases/latest) y descomprime la carpeta.
2. Haz doble clic en **`Abrir SonoSticker.bat`**.
3. Se abrirá `http://localhost:3000` automáticamente sin instalar nada en tu PC.

### Windows (Versión Ligera / No portable)
1. Descarga `SonoSticker-v1.3.0-Windows-Ligero.zip` (o clona este repositorio).
2. Haz doble clic en **`Abrir SonoSticker.bat`**.
3. Si no tienes Node.js 20+, te preguntará (`S/N`) si deseas instalar Node.js LTS automáticamente; la primera vez descargará las dependencias (`npm install`) y abrirá `http://localhost:3000`.

### macOS / Linux
Requiere **Node.js 20+** instalado ([nodejs.org](https://nodejs.org/)).
```bash
chmod +x abrir-sonosticker.sh
./abrir-sonosticker.sh
```

### Manual (cualquier sistema con Node.js 20+)
```bash
npm install
npm start
```

---

## Primera vinculación con WhatsApp

1. Al abrir SonoSticker, haz clic en el botón **Ver QR** en la barra superior (cuando el estado indique `Escanea el QR`).
2. En tu teléfono ve a **WhatsApp -> Dispositivos vinculados -> Vincular un dispositivo** y escanea el código.
3. Tu sesión se guarda localmente en la carpeta `auth_info/` para que no tengas que escanear el QR cada vez que abras la app.

---

## Privacidad y uso local

- Todo el procesamiento de video, imagen y audio ocurre **100% en tu propia PC** con FFmpeg (incluido mediante `ffmpeg-static`).
- Las credenciales de sesión (`auth_info/`) y los archivos temporales (`tmp-uploads/`, `tmp-previews/`) están excluidos en `.gitignore` y nunca se suben al repositorio ni se comparten en los Releases.

---

## Aviso

Este proyecto utiliza `@whiskeysockets/baileys` (implementación no oficial de WhatsApp Web) con soporte nativo para `audioStickerMessage` (tag `134`) y `StickerMessage.audioMessage` (tag `26`), además de inyección EXIF (`0x5741`) y `streamingSidecar`. Úsalo bajo tu propia responsabilidad y de forma moderada/personal para evitar restricciones en tu cuenta.
