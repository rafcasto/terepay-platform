/**
 * Upload size limits shared by the browser and the API routes.
 *
 * Every upload route runs as a Vercel serverless function, and Vercel rejects
 * request bodies over 4.5 MB at the edge with an HTML 413 that never reaches
 * our code — the browser then shows "Network error". So the *effective* cap
 * is 4.5 MB regardless of what a route checks. We advertise and enforce
 * 4 MB to leave headroom for multipart overhead.
 *
 * Images are downscaled/re-encoded in the browser before upload (see
 * `prepare-upload.ts`), so photos of any size still get through. PDFs and
 * CSVs cannot be shrunk client-side and must already be under the cap.
 */
export const UPLOAD_MAX_BYTES = 4 * 1024 * 1024;
export const UPLOAD_MAX_LABEL = '4 MB';

/** Image types the browser can decode onto a canvas and re-encode. */
export const COMPRESSIBLE_IMAGE_TYPES: ReadonlySet<string> = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
]);

export function uploadTooLargeMessage(kind: 'pdf' | 'file' = 'file'): string {
  return kind === 'pdf'
    ? `This PDF is over ${UPLOAD_MAX_LABEL}. Export it at a smaller size, or take a clear photo of the document instead.`
    : `File must be smaller than ${UPLOAD_MAX_LABEL}.`;
}
