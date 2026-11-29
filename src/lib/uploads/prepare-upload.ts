import {
  COMPRESSIBLE_IMAGE_TYPES,
  UPLOAD_MAX_BYTES,
  uploadTooLargeMessage,
} from '@/lib/uploads/limits';

/**
 * Browser-side preparation of a file before it is POSTed to an upload route.
 *
 *  - Images (JPEG / PNG / WebP) are downscaled to at most `maxEdge` pixels on
 *    the long side and re-encoded as JPEG, stepping the quality down until the
 *    result fits under `UPLOAD_MAX_BYTES`. A 6–12 MB phone photo of a passport
 *    typically ends up at well under 1 MB and remains perfectly legible.
 *    Small images that already fit are sent untouched.
 *  - Anything else (PDF, CSV) is passed through if it fits, otherwise an
 *    `UploadTooLargeError` with a user-facing message is thrown.
 *
 * Never silently drops a file: if the image cannot be decoded (corrupt, or a
 * format the browser can't rasterise) the original is used when it fits, and
 * the too-large error is thrown when it doesn't.
 */

export class UploadTooLargeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UploadTooLargeError';
  }
}

export interface PrepareUploadOptions {
  /** Longest edge after downscaling, in pixels. */
  maxEdge?: number;
  /** Starting JPEG quality (0–1). */
  quality?: number;
  /** Images under this size are left untouched. */
  skipBelowBytes?: number;
}

export interface PreparedUpload {
  file: File;
  /** True when the image was re-encoded. */
  compressed: boolean;
  originalSize: number;
}

const DEFAULTS: Required<PrepareUploadOptions> = {
  maxEdge: 2000,
  quality: 0.85,
  skipBelowBytes: 1024 * 1024,
};

export async function prepareFileForUpload(
  file: File,
  options: PrepareUploadOptions = {},
): Promise<PreparedUpload> {
  const opts = { ...DEFAULTS, ...options };
  const originalSize = file.size;

  if (!COMPRESSIBLE_IMAGE_TYPES.has(file.type)) {
    if (file.size > UPLOAD_MAX_BYTES) {
      throw new UploadTooLargeError(uploadTooLargeMessage(file.type === 'application/pdf' ? 'pdf' : 'file'));
    }
    return { file, compressed: false, originalSize };
  }

  if (file.size <= opts.skipBelowBytes && file.size <= UPLOAD_MAX_BYTES) {
    return { file, compressed: false, originalSize };
  }

  let bitmap: ImageBitmap | HTMLImageElement;
  try {
    bitmap = await decodeImage(file);
  } catch {
    if (file.size > UPLOAD_MAX_BYTES) throw new UploadTooLargeError(uploadTooLargeMessage('file'));
    return { file, compressed: false, originalSize };
  }

  try {
    const { width, height } = fit(bitmap.width, bitmap.height, opts.maxEdge);
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Canvas unavailable');
    // JPEG has no alpha — flatten transparent PNGs onto white so text stays dark-on-light.
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, width, height);
    ctx.drawImage(bitmap, 0, 0, width, height);

    let quality = opts.quality;
    let blob = await toJpegBlob(canvas, quality);
    while (blob.size > UPLOAD_MAX_BYTES && quality > 0.4) {
      quality -= 0.1;
      blob = await toJpegBlob(canvas, quality);
    }
    if (blob.size > UPLOAD_MAX_BYTES) {
      throw new UploadTooLargeError(uploadTooLargeMessage('file'));
    }

    const name = file.name.replace(/\.(png|webp|jpe?g)$/i, '') + '.jpg';
    const out = new File([blob], name, { type: 'image/jpeg', lastModified: file.lastModified });
    return { file: out, compressed: true, originalSize };
  } catch (err) {
    if (err instanceof UploadTooLargeError) throw err;
    if (file.size > UPLOAD_MAX_BYTES) throw new UploadTooLargeError(uploadTooLargeMessage('file'));
    return { file, compressed: false, originalSize };
  } finally {
    if ('close' in bitmap && typeof bitmap.close === 'function') bitmap.close();
  }
}

function fit(w: number, h: number, maxEdge: number): { width: number; height: number } {
  const longest = Math.max(w, h);
  if (longest <= maxEdge) return { width: w, height: h };
  const scale = maxEdge / longest;
  return { width: Math.max(1, Math.round(w * scale)), height: Math.max(1, Math.round(h * scale)) };
}

async function decodeImage(file: File): Promise<ImageBitmap | HTMLImageElement> {
  if (typeof createImageBitmap === 'function') {
    try {
      // `from-image` honours EXIF orientation so rotated phone photos come out upright.
      return await createImageBitmap(file, { imageOrientation: 'from-image' });
    } catch {
      /* fall through to <img> decoding */
    }
  }
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.decoding = 'async';
    await new Promise<void>((resolve, reject) => {
      img.onload = () => resolve();
      img.onerror = () => reject(new Error('Image decode failed'));
      img.src = url;
    });
    return img;
  } finally {
    URL.revokeObjectURL(url);
  }
}

function toJpegBlob(canvas: HTMLCanvasElement, quality: number): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error('Image encode failed'))),
      'image/jpeg',
      quality,
    );
  });
}
