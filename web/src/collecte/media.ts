// Client-side media preparation: photo compression (canvas) and
// audio recording format negotiation (MediaRecorder).

export const MAX_PHOTO_DIM = 2048;
export const PHOTO_QUALITY = 0.82;
export const MAX_PHOTO_BYTES = 25 * 1024 * 1024;
export const MAX_AUDIO_BYTES = 30 * 1024 * 1024;
export const MAX_AUDIO_MS = 300_000;
export const MIN_AUDIO_MS = 500;

export class MediaPreparationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MediaPreparationError';
  }
}

export interface PreparedPhoto {
  blob: Blob;
  mime: string;
  width: number;
  height: number;
  fileName: string;
  compressed: boolean;
}

interface DecodedImage {
  source: CanvasImageSource;
  width: number;
  height: number;
  release: () => void;
}

async function decodeImage(file: File): Promise<DecodedImage> {
  // 1) createImageBitmap: fast, applies EXIF orientation by default.
  if (typeof createImageBitmap === 'function') {
    try {
      let bitmap: ImageBitmap;
      try {
        bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
      } catch {
        bitmap = await createImageBitmap(file);
      }
      return {
        source: bitmap,
        width: bitmap.width,
        height: bitmap.height,
        release: () => bitmap.close(),
      };
    } catch {
      /* try <img> */
    }
  }
  // 2) HTMLImageElement + object URL (Safari, HEIC on iOS…).
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const image = new Image();
      image.decoding = 'async';
      image.onload = () => resolve(image);
      image.onerror = () => reject(new Error('decode_failed'));
      image.src = url;
    });
    const width = img.naturalWidth || img.width;
    const height = img.naturalHeight || img.height;
    if (!width || !height) throw new Error('decode_failed');
    return {
      source: img,
      width,
      height,
      release: () => URL.revokeObjectURL(url),
    };
  } catch (err) {
    URL.revokeObjectURL(url);
    throw err;
  }
}

function canvasToJpeg(canvas: HTMLCanvasElement, quality: number): Promise<Blob> {
  return new Promise((resolve, reject) => {
    try {
      canvas.toBlob(
        (blob) => {
          if (blob) resolve(blob);
          else reject(new MediaPreparationError('The photo could not be compressed.'));
        },
        'image/jpeg',
        quality,
      );
    } catch {
      reject(new MediaPreparationError('The photo could not be compressed.'));
    }
  });
}

/**
 * Compresses a photo on the device: max dimension 2048 px, JPEG re-encoding
 * at quality ~0.82. HEIC/HEIF images that the browser cannot decode are
 * sent as they are (with an explicit image/heic or image/heif MIME type):
 * the backend converts them to JPEG on upload.
 */
export async function preparePhoto(file: File): Promise<PreparedPhoto> {
  if (!file || file.size === 0) {
    throw new MediaPreparationError('The selected file is empty.');
  }
  const declared = (file.type || '').toLowerCase();
  const ext = file.name.toLowerCase().split('.').pop() ?? '';
  const looksHeic = declared === 'image/heic' || declared === 'image/heif' || ext === 'heic' || ext === 'heif';
  if (declared && !declared.startsWith('image/')) {
    throw new MediaPreparationError('This file is not an image. Choose a photo.');
  }
  if (file.size > MAX_PHOTO_BYTES) {
    throw new MediaPreparationError('This photo exceeds 25 MB. Choose a smaller image.');
  }

  let decoded: DecodedImage;
  try {
    decoded = await decodeImage(file);
  } catch {
    if (looksHeic) {
      // HEIC not decodable here (Chrome in particular): send the original bytes
      // with an explicit HEIC/HEIF MIME type (the server converts them to JPEG).
      const mime = declared === 'image/heif' || ext === 'heif' ? 'image/heif' : 'image/heic';
      const blob = (file.type || '').toLowerCase() === mime ? file : new Blob([file], { type: mime });
      return {
        blob,
        mime,
        width: 0,
        height: 0,
        fileName: `photo-${Date.now()}.${mime === 'image/heif' ? 'heif' : 'heic'}`,
        compressed: false,
      };
    }
    throw new MediaPreparationError(
      'This image could not be read by your browser. Try a JPEG or PNG photo.',
    );
  }

  try {
    const { width: srcW, height: srcH } = decoded;
    const scale = Math.min(1, MAX_PHOTO_DIM / Math.max(srcW, srcH));
    const width = Math.max(1, Math.round(srcW * scale));
    const height = Math.max(1, Math.round(srcH * scale));
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new MediaPreparationError('Your browser cannot compress this photo.');
    }
    // Light paper background for transparent PNGs (JPEG has no alpha).
    ctx.fillStyle = '#fffaf0';
    ctx.fillRect(0, 0, width, height);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(decoded.source, 0, 0, width, height);

    let blob = await canvasToJpeg(canvas, PHOTO_QUALITY);
    if (blob.size > MAX_PHOTO_BYTES) {
      for (const q of [0.7, 0.6, 0.5, 0.4]) {
        blob = await canvasToJpeg(canvas, q);
        if (blob.size <= MAX_PHOTO_BYTES) break;
      }
    }
    if (blob.size > MAX_PHOTO_BYTES) {
      throw new MediaPreparationError('This photo is still too large after compression (max 25 MB).');
    }
    return {
      blob,
      mime: 'image/jpeg',
      width,
      height,
      fileName: `photo-${Date.now()}.jpg`,
      compressed: true,
    };
  } finally {
    decoded.release();
  }
}

/** Picks the recording format: audio/mp4 if supported, otherwise webm/opus. */
export function pickAudioMime(): string {
  if (typeof MediaRecorder === 'undefined') return '';
  const candidates = ['audio/mp4', 'audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus'];
  for (const candidate of candidates) {
    try {
      if (typeof MediaRecorder.isTypeSupported !== 'function') return '';
      if (MediaRecorder.isTypeSupported(candidate)) return candidate;
    } catch {
      /* next */
    }
  }
  return '';
}

export function baseAudioMime(mime: string): string {
  const base = (mime || '').split(';')[0].trim().toLowerCase();
  if (base === 'audio/mp4' || base === 'audio/x-m4a' || base === 'audio/m4a') return 'audio/mp4';
  if (base === 'audio/webm') return 'audio/webm';
  if (base === 'audio/ogg') return 'audio/ogg';
  if (base === 'audio/mpeg' || base === 'audio/mp3') return 'audio/mpeg';
  if (base === 'audio/wav' || base === 'audio/x-wav' || base === 'audio/wave') return 'audio/wav';
  return base || 'audio/webm';
}

export function audioExtension(mime: string): string {
  switch (baseAudioMime(mime)) {
    case 'audio/mp4':
      return 'm4a';
    case 'audio/ogg':
      return 'ogg';
    case 'audio/mpeg':
      return 'mp3';
    case 'audio/wav':
      return 'wav';
    default:
      return 'webm';
  }
}

export function canRecordAudio(): boolean {
  return (
    typeof MediaRecorder !== 'undefined' &&
    typeof navigator !== 'undefined' &&
    !!navigator.mediaDevices &&
    typeof navigator.mediaDevices.getUserMedia === 'function'
  );
}

/** Clear message for a microphone access denial/error. */
export function microphoneErrorMessage(err: unknown): string {
  const name = err instanceof DOMException ? err.name : (err as { name?: string } | null)?.name ?? '';
  switch (name) {
    case 'NotAllowedError':
    case 'PermissionDeniedError':
    case 'SecurityError':
      return 'Microphone access denied. Allow the microphone for this site in your browser settings, then try again.';
    case 'NotFoundError':
    case 'DevicesNotFoundError':
      return 'No microphone was detected on this device.';
    case 'NotReadableError':
    case 'TrackStartError':
      return 'The microphone is already being used by another application, or is unavailable.';
    case 'OverconstrainedError':
      return 'The microphone on this device is not suitable for recording.';
    default:
      return 'Audio recording could not start. Check your microphone, then try again.';
  }
}
