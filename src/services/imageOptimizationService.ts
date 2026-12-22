import { ref, uploadBytesResumable, getDownloadURL, deleteObject } from 'firebase/storage';
import { storage } from '../firebase';

export type ImageVariantSize = 'thumbnail' | 'card' | 'gallery' | 'full';

export type ImageUploadCategory = 'listings' | 'activities' | 'verifications' | 'dmc_packages';

export interface ImageVariantSpec {
  maxWidth: number;
  maxHeight: number;
  quality: number;
}

export const IMAGE_VARIANT_TARGETS: Record<ImageVariantSize, ImageVariantSpec> = {
  thumbnail: { maxWidth: 320, maxHeight: 320, quality: 0.78 },
  card: { maxWidth: 640, maxHeight: 640, quality: 0.82 },
  gallery: { maxWidth: 1600, maxHeight: 1600, quality: 0.84 },
  full: { maxWidth: 1920, maxHeight: 1920, quality: 0.86 },
};

export type ImageVariantsMap = Partial<Record<ImageVariantSize, string>>;

export interface ImageStorageMetadata {
  id: string;
  url: string;
  variants: ImageVariantsMap;
  storagePaths: Partial<Record<ImageVariantSize, string>>;
  contentType: string;
  width: number;
  height: number;
  originalBytes: number;
  totalUploadedBytes: number;
  uploadedAt: string;
  isPrivate?: boolean;
}

export interface LabeledMediaReference {
  url?: string;
  imageIndex?: number;
  label?: string;
}

export interface NormalizedMediaItem {
  url: string;
  label?: string;
  variants?: ImageVariantsMap;
  storagePaths?: Partial<Record<ImageVariantSize, string>>;
  metadata?: ImageStorageMetadata;
}

export const MAX_SOURCE_IMAGE_BYTES = 20 * 1024 * 1024; // 20 MB before client resize/compression
export const MAX_UPLOADED_VARIANT_BYTES = 5 * 1024 * 1024; // 5 MB after compression
export const UPLOAD_TIMEOUT_MS = 30_000;

export const SUPPORTED_IMAGE_MIME_TYPES = new Set([
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
]);

export const SUPPORTED_IMAGE_EXTENSIONS = new Set([
  '.jpg',
  '.jpeg',
  '.png',
  '.webp',
]);

export interface ImageValidationResult {
  valid: boolean;
  error?: string;
}

/**
 * Validates image file type, extension, and byte bounds prior to optimization.
 */
export function validateUploadImageFile(
  file: File | Blob | null | undefined,
  options?: { maxBytes?: number; fileName?: string }
): ImageValidationResult {
  if (!file) {
    return { valid: false, error: 'No image file provided.' };
  }

  const maxBytes = options?.maxBytes ?? MAX_SOURCE_IMAGE_BYTES;
  const name = (file as File).name || options?.fileName || 'image.jpg';
  const extMatch = name.toLowerCase().match(/(\.[a-z0-9]+)$/);
  const ext = extMatch ? extMatch[1] : '';
  const mime = (file.type || '').toLowerCase();

  if (mime && !SUPPORTED_IMAGE_MIME_TYPES.has(mime)) {
    return {
      valid: false,
      error: `Unsupported image format "${mime}" for "${name}". Please upload JPEG, PNG, or WebP images.`,
    };
  }

  if (ext && !SUPPORTED_IMAGE_EXTENSIONS.has(ext)) {
    return {
      valid: false,
      error: `Unsupported file extension "${ext}" for "${name}". Only .jpg, .jpeg, .png, and .webp are allowed.`,
    };
  }

  if (!mime && !ext) {
    return {
      valid: false,
      error: `Unable to determine image format for "${name}". Please select a JPEG, PNG, or WebP image.`,
    };
  }

  if (file.size === 0) {
    return {
      valid: false,
      error: `"${name}" is empty (0 bytes). Please choose a valid image.`,
    };
  }

  if (file.size > maxBytes) {
    const sizeMb = (file.size / (1024 * 1024)).toFixed(1);
    const limitMb = Math.round(maxBytes / (1024 * 1024));
    return {
      valid: false,
      error: `"${name}" is ${sizeMb} MB, exceeding the ${limitMb} MB source limit. Please choose a smaller file.`,
    };
  }

  return { valid: true };
}

/**
 * Checks if a string represents an inline base64 data URI or raw base64 blob payload.
 */
export function isInlineBase64Image(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed) return false;
  if (/^data:image\/[a-zA-Z0-9+.-]+;base64,/i.test(trimmed)) return true;
  if (/^data:[^;]+;base64,/i.test(trimmed)) return true;
  if (
    trimmed.length > 512 &&
    !trimmed.startsWith('http://') &&
    !trimmed.startsWith('https://') &&
    !trimmed.startsWith('/') &&
    /^[A-Za-z0-9+/=]+$/.test(trimmed.slice(0, 256))
  ) {
    return true;
  }
  return false;
}

/**
 * Validates that a persistence payload does not contain inline base64 image payloads.
 */
export function assertNoInlineBase64Images(
  payload: any,
  throwContextLabel?: string
): {
  valid: boolean;
  offendingPaths: string[];
} {
  const offendingPaths: string[] = [];

  const checkUrl = (val: unknown, path: string) => {
    if (isInlineBase64Image(val)) {
      offendingPaths.push(path);
    }
  };

  if (!payload || typeof payload !== 'object') {
    return { valid: true, offendingPaths: [] };
  }

  if (Array.isArray(payload)) {
    payload.forEach((item: unknown, idx: number) => {
      if (typeof item === 'string') {
        checkUrl(item, `[${idx}]`);
      } else if (item && typeof item === 'object' && 'url' in item) {
        checkUrl((item as { url?: unknown }).url, `[${idx}].url`);
      }
    });
  } else {
    if (Array.isArray(payload.images)) {
      payload.images.forEach((img: unknown, idx: number) => checkUrl(img, `images[${idx}]`));
    }

    if (Array.isArray(payload.labeledImages)) {
      payload.labeledImages.forEach((item: any, idx: number) => {
        if (item && typeof item === 'object') {
          checkUrl(item.url, `labeledImages[${idx}].url`);
        }
      });
    }

    if (Array.isArray(payload.accommodations)) {
      payload.accommodations.forEach((unit: any, uIdx: number) => {
        if (unit && Array.isArray(unit.photos)) {
          unit.photos.forEach((photo: unknown, pIdx: number) =>
            checkUrl(photo, `accommodations[${uIdx}].photos[${pIdx}]`)
          );
        }
      });
    }

    for (const field of [
      'coverImage',
      'docPhotoUrl',
      'docFrontPhotoUrl',
      'docBackPhotoUrl',
      'utilityBillUrl',
    ]) {
      if (field in payload) {
        checkUrl(payload[field], field);
      }
    }
  }

  if (throwContextLabel !== undefined && offendingPaths.length > 0) {
    throw new Error(
      `${throwContextLabel} cannot contain inline base64 images (${offendingPaths.join(', ')}). Please upload images to Firebase Storage first.`
    );
  }

  return {
    valid: offendingPaths.length === 0,
    offendingPaths,
  };
}

/**
 * Parses JPEG EXIF Orientation tag (0x0112) from binary bytes.
 * Returns 1..8 (defaults to 1 if absent, non-JPEG, or malformed).
 */
export function parseJpegExifOrientation(input: ArrayBuffer | Uint8Array): number {
  const view =
    input instanceof Uint8Array
      ? new DataView(input.buffer, input.byteOffset, input.byteLength)
      : new DataView(input);

  if (view.byteLength < 12) return 1;
  // Verify JPEG SOI marker 0xFFD8
  if (view.getUint16(0, false) !== 0xffd8) return 1;

  let offset = 2;
  while (offset + 4 <= view.byteLength) {
    const marker = view.getUint16(offset, false);
    offset += 2;

    // Stop at Start of Scan (0xFFDA) or EOI (0xFFD9)
    if (marker === 0xffda || marker === 0xffd9) break;
    // Skip standalone markers without length
    if ((marker & 0xff00) !== 0xff00) break;
    if (offset + 2 > view.byteLength) break;

    const segmentLength = view.getUint16(offset, false);
    if (segmentLength < 2 || offset + segmentLength > view.byteLength) break;

    // APP1 marker (0xFFE1)
    if (marker === 0xffe1 && segmentLength >= 16) {
      const headerOffset = offset + 2;
      // Check "Exif\0\0"
      if (
        view.getUint32(headerOffset, false) === 0x45786966 &&
        view.getUint16(headerOffset + 4, false) === 0x0000
      ) {
        const tiffOffset = headerOffset + 6;
        if (tiffOffset + 8 > view.byteLength) return 1;

        const byteOrder = view.getUint16(tiffOffset, false);
        const littleEndian = byteOrder === 0x4949; // 'II'
        if (!littleEndian && byteOrder !== 0x4d4d) return 1; // 'MM'

        // Verify TIFF magic 0x002A
        if (view.getUint16(tiffOffset + 2, littleEndian) !== 0x002a) return 1;

        const firstIfdOffset = view.getUint32(tiffOffset + 4, littleEndian);
        const ifdStart = tiffOffset + firstIfdOffset;
        if (ifdStart + 2 > view.byteLength) return 1;

        const entryCount = view.getUint16(ifdStart, littleEndian);
        for (let i = 0; i < entryCount; i++) {
          const entryOffset = ifdStart + 2 + i * 12;
          if (entryOffset + 12 > view.byteLength) break;
          const tag = view.getUint16(entryOffset, littleEndian);
          if (tag === 0x0112) {
            const orientation = view.getUint16(entryOffset + 8, littleEndian);
            return orientation >= 1 && orientation <= 8 ? orientation : 1;
          }
        }
      }
      return 1;
    }

    offset += segmentLength;
  }

  return 1;
}

export interface ExifCanvasTransform {
  canvasWidth: number;
  canvasHeight: number;
  swapAxes: boolean;
  matrix: [number, number, number, number, number, number];
}

/**
 * Computes normalized 2D canvas transform matrix & rotated output dimensions for EXIF orientations 1..8.
 */
export function getExifCanvasTransform(
  orientation: number,
  width: number,
  height: number
): ExifCanvasTransform {
  const safeOrientation = orientation >= 1 && orientation <= 8 ? orientation : 1;
  switch (safeOrientation) {
    case 2: // Horizontal flip
      return { canvasWidth: width, canvasHeight: height, swapAxes: false, matrix: [-1, 0, 0, 1, width, 0] };
    case 3: // 180° rotate
      return { canvasWidth: width, canvasHeight: height, swapAxes: false, matrix: [-1, 0, 0, -1, width, height] };
    case 4: // Vertical flip
      return { canvasWidth: width, canvasHeight: height, swapAxes: false, matrix: [1, 0, 0, -1, 0, height] };
    case 5: // Transpose
      return { canvasWidth: height, canvasHeight: width, swapAxes: true, matrix: [0, 1, 1, 0, 0, 0] };
    case 6: // 90° CW
      return { canvasWidth: height, canvasHeight: width, swapAxes: true, matrix: [0, 1, -1, 0, height, 0] };
    case 7: // Transverse
      return { canvasWidth: height, canvasHeight: width, swapAxes: true, matrix: [0, -1, -1, 0, height, width] };
    case 8: // 270° CW / 90° CCW
      return { canvasWidth: height, canvasHeight: width, swapAxes: true, matrix: [0, -1, 1, 0, 0, width] };
    case 1:
    default:
      return { canvasWidth: width, canvasHeight: height, swapAxes: false, matrix: [1, 0, 0, 1, 0, 0] };
  }
}

/**
 * Calculates target resize dimensions preserving aspect ratio and strictly avoiding upscaling.
 */
export function calculateTargetDimensions(
  srcWidth: number,
  srcHeight: number,
  maxWidth: number,
  maxHeight: number
): { width: number; height: number; wasDownscaled: boolean } {
  if (srcWidth <= 0 || srcHeight <= 0) {
    return { width: 1, height: 1, wasDownscaled: false };
  }

  if (srcWidth <= maxWidth && srcHeight <= maxHeight) {
    return {
      width: Math.round(srcWidth),
      height: Math.round(srcHeight),
      wasDownscaled: false,
    };
  }

  const ratio = Math.min(maxWidth / srcWidth, maxHeight / srcHeight);
  return {
    width: Math.max(1, Math.round(srcWidth * ratio)),
    height: Math.max(1, Math.round(srcHeight * ratio)),
    wasDownscaled: true,
  };
}

/**
 * Checks whether an RGBA buffer contains any transparent or semi-transparent pixel.
 */
export function detectAlphaChannelInRgba(rgba: Uint8ClampedArray | Uint8Array): boolean {
  for (let i = 3; i < rgba.length; i += 4) {
    if (rgba[i] < 255) return true;
  }
  return false;
}

/**
 * Selects optimal output MIME type and file extension while preserving transparency on PNG assets.
 */
export function selectOutputImageFormat(
  inputMime: string,
  hasAlpha: boolean,
  supportsWebp: boolean
): { mimeType: 'image/webp' | 'image/png' | 'image/jpeg'; extension: 'webp' | 'png' | 'jpg' } {
  const normalized = (inputMime || '').toLowerCase();
  if (supportsWebp) {
    return { mimeType: 'image/webp', extension: 'webp' };
  }
  if (hasAlpha && normalized === 'image/png') {
    return { mimeType: 'image/png', extension: 'png' };
  }
  return { mimeType: 'image/jpeg', extension: 'jpg' };
}

/**
 * Builds canonical Storage object path respecting security boundaries:
 * - listings/{userId}/{scopeId}/...
 * - activities/{userId}/{scopeId}/...
 * - verifications/{userId}/{scopeId}/...  (strictly private KYC)
 */
export function buildStorageObjectPath(params: {
  category: ImageUploadCategory;
  userId: string;
  scopeId: string;
  imageId: string;
  variant: ImageVariantSize;
  extension: string;
}): string {
  const sanitizeSegment = (seg: string) =>
    seg.replace(/[^a-zA-Z0-9_-]/g, '_').replace(/_+/g, '_') || 'default';
  const uid = sanitizeSegment(params.userId);
  const scope = sanitizeSegment(params.scopeId);
  const imgId = sanitizeSegment(params.imageId);
  const ext = params.extension.replace(/[^a-z0-9]/gi, '').toLowerCase() || 'webp';
  return `${params.category}/${uid}/${scope}/${imgId}_${params.variant}.${ext}`;
}

/**
 * Resolves the ideal image URL for a given display surface while preserving full backward
 * compatibility with legacy plain-string `images[]` records.
 */
export function resolveListingImageUrl(
  source: {
    url?: string;
    variants?: ImageVariantsMap;
    imageVariants?: ImageVariantsMap;
    imageMetadata?: ImageStorageMetadata[];
    images?: string[];
  } | string | null | undefined,
  preferredVariant: ImageVariantSize = 'card',
  index = 0
): string {
  if (!source) return '';
  if (typeof source === 'string') return source.trim();

  const metaVariants = source.imageMetadata?.[index]?.variants;
  const variants = source.variants || source.imageVariants || metaVariants;

  if (variants) {
    const fallbackOrder: Record<ImageVariantSize, ImageVariantSize[]> = {
      thumbnail: ['thumbnail', 'card', 'gallery', 'full'],
      card: ['card', 'gallery', 'thumbnail', 'full'],
      gallery: ['gallery', 'full', 'card', 'thumbnail'],
      full: ['full', 'gallery', 'card', 'thumbnail'],
    };
    for (const key of fallbackOrder[preferredVariant]) {
      const candidate = variants[key];
      if (candidate && typeof candidate === 'string' && candidate.trim()) {
        return candidate.trim();
      }
    }
  }

  if (source.url && typeof source.url === 'string' && source.url.trim()) {
    return source.url.trim();
  }
  if (Array.isArray(source.images)) {
    const indexed = source.images[index];
    if (typeof indexed === 'string' && indexed.trim()) {
      return indexed.trim();
    }
    const firstValid = source.images.find(
      (img): img is string => typeof img === 'string' && img.trim().length > 0
    );
    if (firstValid) return firstValid.trim();
  }
  return '';
}

/**
 * Builds a responsive `<img srcSet>` string from stored variant URLs when available.
 */
export function buildImageSrcSet(variants?: ImageVariantsMap | null): string | undefined {
  if (!variants) return undefined;
  const parts: string[] = [];
  if (typeof variants.thumbnail === 'string' && variants.thumbnail.trim()) {
    parts.push(`${variants.thumbnail.trim()} 320w`);
  }
  if (typeof variants.card === 'string' && variants.card.trim()) {
    parts.push(`${variants.card.trim()} 640w`);
  }
  if (typeof variants.gallery === 'string' && variants.gallery.trim()) {
    parts.push(`${variants.gallery.trim()} 1600w`);
  }
  if (typeof variants.full === 'string' && variants.full.trim()) {
    parts.push(`${variants.full.trim()} 1920w`);
  }
  return parts.length > 0 ? parts.join(', ') : undefined;
}

function metadataMatchesUrl(meta: ImageStorageMetadata | undefined, candidateUrl: string): boolean {
  if (!meta) return false;
  if (!candidateUrl) return true;
  if (meta.url === candidateUrl) return true;
  return Object.values(meta.variants || {}).some(
    (v) => typeof v === 'string' && v.trim() === candidateUrl
  );
}

function findMatchingImageMetadata(
  metadata: ImageStorageMetadata[],
  preferredIndex: number,
  candidateUrl: string,
  fallbackIndex?: number
): ImageStorageMetadata | undefined {
  const atPreferred =
    preferredIndex >= 0 && preferredIndex < metadata.length ? metadata[preferredIndex] : undefined;
  if (metadataMatchesUrl(atPreferred, candidateUrl)) {
    return atPreferred;
  }

  if (candidateUrl) {
    const byUrl = metadata.find((m) => metadataMatchesUrl(m, candidateUrl));
    if (byUrl) return byUrl;
    return undefined;
  }

  if (atPreferred) return atPreferred;
  if (typeof fallbackIndex === 'number' && fallbackIndex >= 0 && fallbackIndex < metadata.length) {
    return metadata[fallbackIndex];
  }
  return undefined;
}

/**
 * Normalizes a listing's `images[]`, `labeledImages[]`, and `imageMetadata[]` into ordered gallery items.
 * Handles both new deduplicated `labeledImages` (`imageIndex` references) and legacy duplicated records.
 */
export function normalizeListingGallery(listing: {
  images?: string[];
  labeledImages?: LabeledMediaReference[];
  imageMetadata?: ImageStorageMetadata[];
} | null | undefined): NormalizedMediaItem[] {
  if (!listing) return [];
  const images = Array.isArray(listing.images) ? listing.images : [];
  const labeled = Array.isArray(listing.labeledImages) ? listing.labeledImages : [];
  const metadata = Array.isArray(listing.imageMetadata) ? listing.imageMetadata : [];

  if (labeled.length > 0) {
    const normalizedFromLabeled = labeled
      .map((entry, idx) => {
        if (!entry || typeof entry !== 'object') return null;
        const hasValidRefIdx =
          typeof entry.imageIndex === 'number' &&
          Number.isInteger(entry.imageIndex) &&
          entry.imageIndex >= 0;
        const refIdx = hasValidRefIdx ? entry.imageIndex! : idx;
        const rawImageAtRef =
          refIdx >= 0 && refIdx < images.length && typeof images[refIdx] === 'string'
            ? images[refIdx].trim()
            : '';
        const entryUrl = typeof entry.url === 'string' ? entry.url.trim() : '';
        const candidateUrl = entryUrl || rawImageAtRef || '';
        const meta = findMatchingImageMetadata(
          metadata,
          refIdx,
          candidateUrl,
          hasValidRefIdx ? undefined : idx
        );
        const url = candidateUrl || (typeof meta?.url === 'string' ? meta.url.trim() : '');
        if (!url) return null;
        return {
          url,
          label: entry.label,
          variants: meta?.variants,
          storagePaths: meta?.storagePaths,
          metadata: meta,
        } as NormalizedMediaItem;
      })
      .filter((item): item is NormalizedMediaItem => Boolean(item && item.url));

    if (normalizedFromLabeled.length > 0) {
      return normalizedFromLabeled;
    }
  }

  return images
    .map((rawUrl, idx) => {
      const candidateUrl = typeof rawUrl === 'string' ? rawUrl.trim() : '';
      const meta = findMatchingImageMetadata(metadata, idx, candidateUrl);
      const url = candidateUrl || (typeof meta?.url === 'string' ? meta.url.trim() : '');
      if (!url) return null;
      return {
        url,
        label: idx === 0 ? 'Main View' : idx === 1 ? 'Lounge' : 'Bedroom',
        variants: meta?.variants,
        storagePaths: meta?.storagePaths,
        metadata: meta,
      } as NormalizedMediaItem;
    })
    .filter((item): item is NormalizedMediaItem => Boolean(item && item.url));
}

/**
 * Deduplicates listing photo state before writing to Firestore:
 * - `images[]` stores the canonical URL once per photo (never duplicated inside `labeledImages[]`)
 * - `labeledImages[]` stores `{ imageIndex, label }` preserving labels & ordering without duplicating URLs
 * - `imageMetadata[]` preserves variants & storage paths if present
 */
export function deduplicateListingMedia(
  photos: Array<{ url: string; label?: string; metadata?: ImageStorageMetadata }>,
  metadataByUrl?: Record<string, ImageStorageMetadata>
): {
  images: string[];
  labeledImages: LabeledMediaReference[];
  imageMetadata: ImageStorageMetadata[];
} {
  const seenUrlToIndex = new Map<string, number>();
  const images: string[] = [];
  const labeledImages: LabeledMediaReference[] = [];
  const metadataList: Array<ImageStorageMetadata | undefined> = [];

  for (const photo of photos) {
    const cleanUrl = (photo.url || '').trim();
    if (!cleanUrl) continue;

    let idx = seenUrlToIndex.get(cleanUrl);
    if (idx === undefined) {
      idx = images.length;
      seenUrlToIndex.set(cleanUrl, idx);
      images.push(cleanUrl);
      metadataList.push(photo.metadata || metadataByUrl?.[cleanUrl]);
    }

    labeledImages.push({
      imageIndex: idx,
      ...(photo.label && photo.label.trim() ? { label: photo.label.trim() } : {}),
    });
  }

  const definedMeta = metadataList.filter((m): m is ImageStorageMetadata => Boolean(m));
  return {
    images,
    labeledImages,
    imageMetadata: definedMeta,
  };
}

let cachedWebpSupport: boolean | null = null;
export function detectBrowserWebpSupport(): boolean {
  if (cachedWebpSupport !== null) return cachedWebpSupport;
  if (typeof document === 'undefined') return false;
  try {
    const canvas = document.createElement('canvas');
    canvas.width = 2;
    canvas.height = 2;
    cachedWebpSupport = canvas.toDataURL('image/webp').startsWith('data:image/webp');
  } catch {
    cachedWebpSupport = false;
  }
  return cachedWebpSupport;
}

export interface OptimizedVariantBlob {
  variant: ImageVariantSize;
  blob: Blob;
  width: number;
  height: number;
  bytes: number;
  contentType: string;
  extension: string;
}

export interface OptimizeImageResult {
  variants: Partial<Record<ImageVariantSize, OptimizedVariantBlob>>;
  naturalWidth: number;
  naturalHeight: number;
  originalBytes: number;
  exifOrientation: number;
  hasAlpha: boolean;
}

async function decodeImageSource(
  blob: Blob
): Promise<{
  drawable: ImageBitmap | HTMLImageElement;
  width: number;
  height: number;
  browserAppliedExif: boolean;
  cleanup: () => void;
}> {
  if (typeof createImageBitmap === 'function') {
    try {
      // Request raw unoriented bitmap so we apply EXIF consistently
      const bmp = await createImageBitmap(blob, { imageOrientation: 'none' } as any);
      return {
        drawable: bmp,
        width: bmp.width,
        height: bmp.height,
        browserAppliedExif: false,
        cleanup: () => bmp.close?.(),
      };
    } catch {
      const bmp = await createImageBitmap(blob);
      return {
        drawable: bmp,
        width: bmp.width,
        height: bmp.height,
        browserAppliedExif: true,
        cleanup: () => bmp.close?.(),
      };
    }
  }

  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => {
      resolve({
        drawable: img,
        width: img.naturalWidth || img.width,
        height: img.naturalHeight || img.height,
        browserAppliedExif: true,
        cleanup: () => URL.revokeObjectURL(url),
      });
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('Failed to decode image file. It may be corrupted or in an unsupported format.'));
    };
    img.src = url;
  });
}

function canvasToBlob(canvas: HTMLCanvasElement, mimeType: string, quality: number): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        if (!blob) {
          reject(new Error(`Failed to encode image as ${mimeType}.`));
          return;
        }
        resolve(blob);
      },
      mimeType,
      quality
    );
  });
}

/**
 * Optimizes an input File/Blob in the browser:
 * - Parses JPEG EXIF orientation and normalizes upright pixels
 * - Detects PNG alpha transparency and selects WebP (or PNG fallback)
 * - Resizes requested variants without ever upscaling smaller images
 */
export async function optimizeImageToVariants(
  fileOrBlob: File | Blob,
  options?: {
    variants?: ImageVariantSize[];
  }
): Promise<OptimizeImageResult> {
  const requestedVariants = options?.variants ?? ['thumbnail', 'card', 'gallery', 'full'];
  const arrayBuffer = await fileOrBlob.arrayBuffer();
  const exifOrientation = parseJpegExifOrientation(arrayBuffer);

  const decoded = await decodeImageSource(fileOrBlob);
  try {
    const orientationToApply = decoded.browserAppliedExif ? 1 : exifOrientation;
    const transform = getExifCanvasTransform(orientationToApply, decoded.width, decoded.height);

    // Draw upright full-resolution working canvas
    const baseCanvas = document.createElement('canvas');
    baseCanvas.width = transform.canvasWidth;
    baseCanvas.height = transform.canvasHeight;
    const baseCtx = baseCanvas.getContext('2d');
    if (!baseCtx) {
      throw new Error('Browser 2D canvas context is unavailable for image optimization.');
    }

    baseCtx.save();
    baseCtx.transform(...transform.matrix);
    baseCtx.drawImage(decoded.drawable, 0, 0);
    baseCtx.restore();

    // Detect alpha transparency for PNGs
    let hasAlpha = false;
    if ((fileOrBlob.type || '').toLowerCase() === 'image/png') {
      try {
        const sampleW = Math.min(baseCanvas.width, 256);
        const sampleH = Math.min(baseCanvas.height, 256);
        const probe = document.createElement('canvas');
        probe.width = sampleW;
        probe.height = sampleH;
        const pCtx = probe.getContext('2d');
        if (pCtx) {
          pCtx.drawImage(baseCanvas, 0, 0, sampleW, sampleH);
          const pixels = pCtx.getImageData(0, 0, sampleW, sampleH).data;
          hasAlpha = detectAlphaChannelInRgba(pixels);
        }
      } catch {
        hasAlpha = false;
      }
    }

    const supportsWebp = detectBrowserWebpSupport();
    const outputFormat = selectOutputImageFormat(fileOrBlob.type || 'image/jpeg', hasAlpha, supportsWebp);

    const results: Partial<Record<ImageVariantSize, OptimizedVariantBlob>> = {};
    // Deduplicate identical scaled dimensions by caching blobs per WxHxQ
    const encodedCache = new Map<string, OptimizedVariantBlob>();

    for (const variant of requestedVariants) {
      const spec = IMAGE_VARIANT_TARGETS[variant];
      const target = calculateTargetDimensions(
        baseCanvas.width,
        baseCanvas.height,
        spec.maxWidth,
        spec.maxHeight
      );
      const cacheKey = `${target.width}x${target.height}_${spec.quality}`;
      const existing = encodedCache.get(cacheKey);
      if (existing) {
        results[variant] = { ...existing, variant };
        continue;
      }

      const outCanvas = document.createElement('canvas');
      outCanvas.width = target.width;
      outCanvas.height = target.height;
      const outCtx = outCanvas.getContext('2d');
      if (!outCtx) {
        throw new Error('Failed to create resized canvas context.');
      }

      if (!hasAlpha && outputFormat.mimeType === 'image/jpeg') {
        outCtx.fillStyle = '#ffffff';
        outCtx.fillRect(0, 0, target.width, target.height);
      }
      outCtx.imageSmoothingEnabled = true;
      outCtx.imageSmoothingQuality = 'high';
      outCtx.drawImage(baseCanvas, 0, 0, target.width, target.height);

      const encodedBlob = await canvasToBlob(outCanvas, outputFormat.mimeType, spec.quality);
      const variantRecord: OptimizedVariantBlob = {
        variant,
        blob: encodedBlob,
        width: target.width,
        height: target.height,
        bytes: encodedBlob.size,
        contentType: outputFormat.mimeType,
        extension: outputFormat.extension,
      };
      encodedCache.set(cacheKey, variantRecord);
      results[variant] = variantRecord;
    }

    return {
      variants: results,
      naturalWidth: baseCanvas.width,
      naturalHeight: baseCanvas.height,
      originalBytes: fileOrBlob.size,
      exifOrientation,
      hasAlpha,
    };
  } finally {
    decoded.cleanup();
  }
}

export function formatStorageUploadError(err: any): string {
  if (!err) return 'Image upload failed. Please try again.';
  const code = String(err.code || err.status || '').toLowerCase();
  const msg = String(err.message || '');

  if (code.includes('bucket-not-found') || code === '404' || err.status_ === 404) {
    return 'Firebase Storage bucket is unavailable for project hip-graph-485101-k7.';
  }
  if (code.includes('unauthorized') || code.includes('permission-denied') || code === '403') {
    return 'Permission denied by Firebase Storage security rules. Please ensure you are signed in as the account owner.';
  }
  if (code.includes('unauthenticated')) {
    return 'Authentication required. Please sign in before uploading photos.';
  }
  if (code.includes('canceled') || msg.toLowerCase().includes('timed out')) {
    return 'Upload timed out or was cancelled. Please check your connection and retry.';
  }
  if (code.includes('quota-exceeded')) {
    return 'Firebase Storage quota exceeded.';
  }
  return msg || 'Image upload failed. Please verify your network connection and retry.';
}

async function uploadBlobToStorage(params: {
  storagePath: string;
  blob: Blob;
  contentType: string;
  customMetadata: Record<string, string>;
  onProgress?: (percent: number) => void;
}): Promise<string> {
  const storageRef = ref(storage, params.storagePath);
  const task = uploadBytesResumable(storageRef, params.blob, {
    contentType: params.contentType,
    customMetadata: params.customMetadata,
  });

  return new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => {
      try {
        task.cancel();
      } catch {}
      reject(new Error('Image upload timed out after 30 seconds.'));
    }, UPLOAD_TIMEOUT_MS);

    task.on(
      'state_changed',
      (snap) => {
        if (snap.totalBytes > 0) {
          params.onProgress?.(Math.min(99, Math.round((snap.bytesTransferred / snap.totalBytes) * 100)));
        }
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
      async () => {
        clearTimeout(timer);
        try {
          const url = await getDownloadURL(task.snapshot.ref);
          params.onProgress?.(100);
          resolve(url);
        } catch (urlErr) {
          reject(urlErr);
        }
      }
    );
  });
}

/**
 * Converts a transient browser data URL (e.g., from CameraCaptureModal canvas) into a Blob
 * without persisting base64 anywhere.
 */
export async function dataUrlToBlob(dataUrl: string): Promise<Blob> {
  const res = await fetch(dataUrl);
  if (!res.ok) {
    throw new Error('Could not read captured image data.');
  }
  return res.blob();
}

/**
 * Validates, optimizes (EXIF upright, resized, WebP), and uploads an image + responsive variants
 * directly to Firebase Storage. Never returns or stores base64 in Firestore.
 */
export async function uploadOptimizedImage(
  input: File | Blob | string,
  target: {
    category: ImageUploadCategory;
    userId: string;
    scopeId?: string;
    variants?: ImageVariantSize[];
    isPrivate?: boolean;
    fileName?: string;
  },
  onProgress?: (percent: number) => void
): Promise<ImageStorageMetadata> {
  if (!target.userId || !target.userId.trim()) {
    throw new Error('Authentication required: User ID is required to upload images.');
  }

  let fileOrBlob: File | Blob;
  if (typeof input === 'string') {
    if (!input.startsWith('data:image/')) {
      throw new Error('Unsupported image string input.');
    }
    fileOrBlob = await dataUrlToBlob(input);
  } else {
    fileOrBlob = input;
  }

  const validation = validateUploadImageFile(fileOrBlob, { fileName: target.fileName });
  if (!validation.valid) {
    throw new Error(validation.error || 'Invalid image file.');
  }

  onProgress?.(5);

  const requestedVariants: ImageVariantSize[] =
    target.variants ??
    (target.category === 'verifications'
      ? ['thumbnail', 'full']
      : ['thumbnail', 'card', 'gallery', 'full']);

  const optimized = await optimizeImageToVariants(fileOrBlob, { variants: requestedVariants });
  onProgress?.(20);

  const scopeId = target.scopeId || 'shared';
  const imageId = `img_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const uploadedAt = new Date().toISOString();
  const isPrivate = target.isPrivate ?? target.category === 'verifications';

  const variantEntries = Object.entries(optimized.variants) as Array<[ImageVariantSize, OptimizedVariantBlob]>;
  if (variantEntries.length === 0) {
    throw new Error('Image optimization produced no uploadable variants.');
  }

  // Deduplicate Storage uploads when two variant sizes resolve to identical compressed Blob
  const blobToUrlPromise = new Map<OptimizedVariantBlob, { path: string; urlPromise: Promise<string> }>();
  const variantProgress = new Map<ImageVariantSize, number>();
  const uploadedPathsToCleanup: string[] = [];

  const updateAggregateProgress = () => {
    if (!onProgress || variantEntries.length === 0) return;
    let sum = 0;
    for (const [v] of variantEntries) {
      sum += variantProgress.get(v) ?? 0;
    }
    const avgUpload = sum / variantEntries.length;
    onProgress(Math.min(99, Math.round(20 + avgUpload * 0.8)));
  };

  try {
    const variants: ImageVariantsMap = {};
    const storagePaths: Partial<Record<ImageVariantSize, string>> = {};
    let totalUploadedBytes = 0;
    const seenBlobs = new Set<OptimizedVariantBlob>();

    for (const [variantName, vBlob] of variantEntries) {
      if (vBlob.bytes > MAX_UPLOADED_VARIANT_BYTES) {
        throw new Error(`Optimized ${variantName} image still exceeds 5 MB limit.`);
      }
      if (!seenBlobs.has(vBlob)) {
        seenBlobs.add(vBlob);
        totalUploadedBytes += vBlob.bytes;
      }

      // Check if an identical pixel/quality blob was already queued (reuse same path)
      const matchingEntry = Array.from(blobToUrlPromise.entries()).find(
        ([existing]) =>
          existing.width === vBlob.width &&
          existing.height === vBlob.height &&
          existing.bytes === vBlob.bytes &&
          existing.contentType === vBlob.contentType
      );

      if (matchingEntry) {
        storagePaths[variantName] = matchingEntry[1].path;
        variants[variantName] = await matchingEntry[1].urlPromise;
        variantProgress.set(variantName, 100);
        updateAggregateProgress();
        continue;
      }

      const storagePath = buildStorageObjectPath({
        category: target.category,
        userId: target.userId,
        scopeId,
        imageId,
        variant: variantName,
        extension: vBlob.extension,
      });
      uploadedPathsToCleanup.push(storagePath);

      const urlPromise = uploadBlobToStorage({
        storagePath,
        blob: vBlob.blob,
        contentType: vBlob.contentType,
        customMetadata: {
          userId: target.userId,
          scopeId,
          variant: variantName,
          visibility: isPrivate ? 'private_kyc' : 'public_catalog',
          uploadedAt,
        },
        onProgress: (pct) => {
          variantProgress.set(variantName, pct);
          updateAggregateProgress();
        },
      });

      blobToUrlPromise.set(vBlob, { path: storagePath, urlPromise });
      storagePaths[variantName] = storagePath;
      variants[variantName] = await urlPromise;
    }

    onProgress?.(100);

    const canonicalUrl =
      variants.gallery ||
      variants.full ||
      variants.card ||
      variants.thumbnail ||
      '';

    const primaryFormat = variantEntries[0][1].contentType;

    return {
      id: imageId,
      url: canonicalUrl,
      variants,
      storagePaths,
      contentType: primaryFormat,
      width: optimized.naturalWidth,
      height: optimized.naturalHeight,
      originalBytes: optimized.originalBytes,
      totalUploadedBytes,
      uploadedAt,
      isPrivate,
    };
  } catch (err) {
    // Roll back partial uploads on failure
    await deleteStoragePaths(uploadedPathsToCleanup, target.userId).catch(() => {});
    throw new Error(formatStorageUploadError(err));
  }
}

/**
 * Safely deletes uploaded Firebase Storage objects belonging to `userId`.
 */
export async function deleteStoragePaths(
  paths: Array<string | undefined | null>,
  userId: string
): Promise<number> {
  if (!userId) return 0;
  const uniquePaths = Array.from(
    new Set(
      paths.filter((p): p is string => Boolean(p && typeof p === 'string'))
    )
  ).filter(
    (p) =>
      p.startsWith(`listings/${userId}/`) ||
      p.startsWith(`activities/${userId}/`) ||
      p.startsWith(`verifications/${userId}/`) ||
      p.startsWith(`dmc_packages/${userId}/`)
  );

  let deleted = 0;
  for (const path of uniquePaths) {
    try {
      await deleteObject(ref(storage, path));
      deleted++;
    } catch (err) {
      console.warn('[imageOptimizationService] Storage cleanup warning for', path, err);
    }
  }
  return deleted;
}
