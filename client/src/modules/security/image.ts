// Client-side image processing for gate captures (spec 05 §5.4.5): fix orientation, downscale so the
// longest edge is ≤ 1600 px, re-encode as JPEG ≈0.85. Everything stays in memory (Blobs only).

export const MAX_EDGE = 1600;
export const JPEG_QUALITY = 0.85;
export const ACCEPTED_UPLOAD = 'image/jpeg,image/png,image/webp,image/heic,image/heif,.heic,.heif';
const MAX_INPUT_BYTES = 25 * 1024 * 1024;

export class ImageProcessingError extends Error {
  constructor(
    readonly code: 'UNSUPPORTED' | 'HEIC_UNSUPPORTED' | 'TOO_LARGE' | 'DECODE_FAILED',
    message: string,
  ) {
    super(message);
  }
}

/** Fit (w, h) inside a square of `max` keeping the aspect ratio; never upscales. */
export function fitWithin(w: number, h: number, max = MAX_EDGE): { width: number; height: number } {
  const longest = Math.max(w, h);
  if (longest <= max || longest === 0) return { width: Math.round(w), height: Math.round(h) };
  const k = max / longest;
  return { width: Math.round(w * k), height: Math.round(h * k) };
}

function isHeic(file: Blob & { name?: string }): boolean {
  return /image\/hei[cf]/i.test(file.type) || /\.hei[cf]$/i.test(file.name ?? '');
}

type Drawable = ImageBitmap | HTMLImageElement | HTMLVideoElement;

async function decode(file: Blob): Promise<{ source: Drawable; width: number; height: number; close: () => void }> {
  if (typeof createImageBitmap === 'function') {
    try {
      // 'from-image' applies the EXIF orientation, so the pixels come out upright.
      const bmp = await createImageBitmap(file, { imageOrientation: 'from-image' });
      return { source: bmp, width: bmp.width, height: bmp.height, close: () => bmp.close() };
    } catch {
      // fall through to <img>
    }
  }
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.decoding = 'async';
    img.src = url;
    await img.decode();
    return { source: img, width: img.naturalWidth, height: img.naturalHeight, close: () => undefined };
  } finally {
    URL.revokeObjectURL(url);
  }
}

function canvasToJpeg(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob((b) => (b ? resolve(b) : reject(new ImageProcessingError('DECODE_FAILED', 'Could not encode the photo.'))), 'image/jpeg', JPEG_QUALITY);
  });
}

/** Draw a decoded source (or a live video frame) into a downscaled JPEG. */
export async function drawToJpeg(source: Drawable, width: number, height: number): Promise<Blob> {
  const size = fitWithin(width, height);
  const canvas = document.createElement('canvas');
  canvas.width = size.width;
  canvas.height = size.height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new ImageProcessingError('DECODE_FAILED', 'This browser cannot process photos.');
  ctx.drawImage(source, 0, 0, size.width, size.height);
  const blob = await canvasToJpeg(canvas);
  canvas.width = 0;
  canvas.height = 0;
  return blob;
}

/** Normalise an uploaded/captured file into a JPEG Blob ready to submit. */
export async function processImageFile(file: Blob & { name?: string }): Promise<Blob> {
  if (file.size > MAX_INPUT_BYTES) throw new ImageProcessingError('TOO_LARGE', 'That file is too large (max 25 MB before processing).');
  const heic = isHeic(file);
  if (!heic && file.type && !/^image\/(jpeg|png|webp)$/i.test(file.type)) {
    throw new ImageProcessingError('UNSUPPORTED', 'Use a JPEG, PNG, WebP or HEIC photo.');
  }
  let decoded;
  try {
    decoded = await decode(file);
  } catch {
    if (heic) {
      throw new ImageProcessingError('HEIC_UNSUPPORTED', "This browser can't convert HEIC photos. Take the photo with the camera, or upload a JPEG.");
    }
    throw new ImageProcessingError('DECODE_FAILED', "That file couldn't be read as an image.");
  }
  try {
    return await drawToJpeg(decoded.source, decoded.width, decoded.height);
  } finally {
    decoded.close();
  }
}
