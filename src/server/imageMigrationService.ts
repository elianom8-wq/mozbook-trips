import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { isShowcaseListingId } from '../data/mockListings';
import {
  buildStorageObjectPath,
  calculateTargetDimensions,
  deduplicateListingMedia,
  IMAGE_VARIANT_TARGETS,
  ImageStorageMetadata,
  ImageUploadCategory,
  ImageVariantSize,
  ImageVariantsMap,
  isInlineBase64Image,
  LabeledMediaReference,
} from '../services/imageOptimizationService';

export type MigratableCollection = 'listings' | 'activities_trips' | 'verifications';

export interface ParsedDataUriImage {
  mimeType: string;
  extension: 'jpg' | 'png' | 'webp';
  buffer: Buffer;
  sha1: string;
  rawLength: number;
}

export interface EncodedVariantPayload {
  variant: ImageVariantSize;
  buffer: Buffer;
  width: number;
  height: number;
  contentType: 'image/webp' | 'image/png' | 'image/jpeg';
  extension: 'webp' | 'png' | 'jpg';
  bytes: number;
}

export interface ServerImageProcessor {
  processVariants(
    parsed: ParsedDataUriImage,
    requestedVariants: ImageVariantSize[]
  ): Promise<{
    naturalWidth: number;
    naturalHeight: number;
    variants: Partial<Record<ImageVariantSize, EncodedVariantPayload>>;
  }>;
}

export interface MigrationStorageUploader {
  uploadVariant(params: {
    storagePath: string;
    buffer: Buffer;
    contentType: string;
    isPrivate: boolean;
    customMetadata: Record<string, string>;
  }): Promise<{ downloadUrl: string; gsUri: string }>;
  verifyUploadedObject(params: {
    storagePath: string;
    downloadUrl: string;
    expectedBytes: number;
  }): Promise<boolean>;
  deleteObject?(storagePath: string): Promise<void>;
}

export interface MigrationCheckpointState {
  version: number;
  startedAt: string;
  updatedAt: string;
  completedDocKeys: string[];
  migratedHostTitleKeys: string[];
  failedDocKeys: Array<{ key: string; error: string; timestamp: string }>;
}

export interface CheckpointStore {
  load(): Promise<MigrationCheckpointState>;
  save(state: MigrationCheckpointState): Promise<void>;
}

export interface CrossReferenceCheckResult {
  listingId: string;
  bookingsCount: number;
  specialOffersCount: number;
  inventoryStaySlotsCount: number;
  safeToDeleteOrArchive: boolean;
}

export interface DocumentMigrationRecord {
  collection: MigratableCollection;
  docId: string;
  status: 'migrated' | 'dry_run_planned' | 'skipped_already_migrated' | 'skipped_showcase' | 'skipped_duplicate' | 'skipped_no_base64' | 'skipped_checkpoint' | 'failed';
  reason?: string;
  beforeBytes: number;
  afterBytes: number;
  bytesSaved: number;
  uniqueImagesDecoded: number;
  duplicateImagesDeduplicated: number;
  uploadedVariantsCount: number;
  totalStorageBytesProjected: number;
  createdStoragePaths: string[];
  duplicateOfDocId?: string;
}

export interface ImageMigrationSummary {
  dryRun: boolean;
  batchSize: number;
  collections: MigratableCollection[];
  scannedDocs: number;
  migratedOrPlannedDocs: number;
  skippedAlreadyMigrated: number;
  skippedShowcase: number;
  skippedDuplicate: number;
  skippedNoBase64: number;
  skippedCheckpoint: number;
  failedDocs: number;
  totalBeforeBytes: number;
  totalAfterBytes: number;
  totalBytesSaved: number;
  totalUniqueImagesDecoded: number;
  totalDuplicatesDeduplicated: number;
  totalStorageBytesProjected: number;
  records: DocumentMigrationRecord[];
}

export interface RunImageMigrationOptions {
  adminDb: any;
  storageUploader?: MigrationStorageUploader;
  imageProcessor?: ServerImageProcessor;
  checkpointStore?: CheckpointStore;
  dryRun?: boolean;
  batchSize?: number;
  collections?: MigratableCollection[];
  resumeFromCheckpoint?: boolean;
  skipDuplicateHostTitles?: boolean;
  maxDocsPerCollection?: number;
}

export function isAlreadyStorageUrl(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  return (
    trimmed.startsWith('https://storage.googleapis.com/') ||
    trimmed.startsWith('https://firebasestorage.googleapis.com/') ||
    trimmed.startsWith('gs://')
  );
}

export function parseBase64DataUri(value: unknown): ParsedDataUriImage | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;

  const match = trimmed.match(/^data:(image\/[a-zA-Z0-9+.-]+);base64,([A-Za-z0-9+/=\s]+)$/i);
  if (match) {
    const mimeType = match[1].toLowerCase();
    const base64Body = match[2].replace(/\s+/g, '');
    const buffer = Buffer.from(base64Body, 'base64');
    if (buffer.length === 0) return null;

    let extension: 'jpg' | 'png' | 'webp' = 'jpg';
    if (mimeType.includes('png')) extension = 'png';
    else if (mimeType.includes('webp')) extension = 'webp';

    return {
      mimeType,
      extension,
      buffer,
      sha1: crypto.createHash('sha1').update(buffer).digest('hex'),
      rawLength: trimmed.length,
    };
  }

  if (isInlineBase64Image(trimmed) && !trimmed.startsWith('data:')) {
    const buffer = Buffer.from(trimmed, 'base64');
    if (buffer.length === 0) return null;
    return {
      mimeType: 'image/jpeg',
      extension: 'jpg',
      buffer,
      sha1: crypto.createHash('sha1').update(buffer).digest('hex'),
      rawLength: trimmed.length,
    };
  }

  return null;
}

/**
 * Lightweight image header parser (PNG IHDR, JPEG SOF0/SOF2, WebP VP8/VP8X)
 * used when native `sharp` binary is unavailable in constrained runtimes.
 */
export function inspectImageDimensionsFromBuffer(buffer: Buffer): { width: number; height: number } {
  if (buffer.length >= 24 && buffer.toString('ascii', 1, 4) === 'PNG') {
    return {
      width: buffer.readUInt32BE(16),
      height: buffer.readUInt32BE(20),
    };
  }

  if (buffer.length >= 30 && buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') {
    const chunk = buffer.toString('ascii', 12, 16);
    if (chunk === 'VP8X' && buffer.length >= 30) {
      const w = 1 + (buffer[24] | (buffer[25] << 8) | (buffer[26] << 16));
      const h = 1 + (buffer[27] | (buffer[28] << 8) | (buffer[29] << 16));
      return { width: w, height: h };
    }
    if (chunk === 'VP8 ' && buffer.length >= 30) {
      return {
        width: buffer.readUInt16LE(26) & 0x3fff,
        height: buffer.readUInt16LE(28) & 0x3fff,
      };
    }
  }

  if (buffer.length >= 4 && buffer[0] === 0xff && buffer[1] === 0xd8) {
    let offset = 2;
    while (offset + 8 < buffer.length) {
      if (buffer[offset] !== 0xff) break;
      const marker = buffer[offset + 1];
      offset += 2;
      if (marker === 0xd9 || marker === 0xda) break;
      const segLen = buffer.readUInt16BE(offset);
      if (segLen < 2 || offset + segLen > buffer.length) break;
      if (
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf)
      ) {
        if (offset + 7 <= buffer.length) {
          return {
            height: buffer.readUInt16BE(offset + 3),
            width: buffer.readUInt16BE(offset + 5),
          };
        }
      }
      offset += segLen;
    }
  }

  return { width: 1200, height: 900 };
}

export class DefaultNodeImageProcessor implements ServerImageProcessor {
  private sharpFactory: any | null | undefined = undefined;

  private async getSharp(): Promise<any | null> {
    if (this.sharpFactory !== undefined) return this.sharpFactory;
    try {
      const sharpModuleName = 'sharp';
      const mod = await import(/* @vite-ignore */ sharpModuleName);
      this.sharpFactory = mod?.default || mod;
    } catch {
      this.sharpFactory = null;
    }
    return this.sharpFactory;
  }

  async processVariants(
    parsed: ParsedDataUriImage,
    requestedVariants: ImageVariantSize[]
  ): Promise<{
    naturalWidth: number;
    naturalHeight: number;
    variants: Partial<Record<ImageVariantSize, EncodedVariantPayload>>;
  }> {
    const sharp = await this.getSharp();
    if (sharp) {
      const rotated = sharp(parsed.buffer).rotate();
      const meta = await rotated.metadata();
      const naturalWidth = meta.width || 1200;
      const naturalHeight = meta.height || 900;
      const hasAlpha = Boolean(meta.hasAlpha && parsed.mimeType === 'image/png');
      const variants: Partial<Record<ImageVariantSize, EncodedVariantPayload>> = {};

      for (const variant of requestedVariants) {
        const spec = IMAGE_VARIANT_TARGETS[variant];
        const target = calculateTargetDimensions(naturalWidth, naturalHeight, spec.maxWidth, spec.maxHeight);
        let pipeline = sharp(parsed.buffer).rotate().resize(target.width, target.height, {
          fit: 'inside',
          withoutEnlargement: true,
        });

        let contentType: 'image/webp' | 'image/png' | 'image/jpeg' = 'image/webp';
        let extension: 'webp' | 'png' | 'jpg' = 'webp';
        const qualityPct = Math.round(spec.quality * 100);

        if (hasAlpha) {
          pipeline = pipeline.webp({ quality: qualityPct, alphaQuality: 90 });
        } else {
          pipeline = pipeline.webp({ quality: qualityPct });
        }

        const outBuffer = await pipeline.toBuffer();
        variants[variant] = {
          variant,
          buffer: outBuffer,
          width: target.width,
          height: target.height,
          contentType,
          extension,
          bytes: outBuffer.length,
        };
      }

      return { naturalWidth, naturalHeight, variants };
    }

    // Pure-Node structural fallback (used in tests or when sharp native binary is absent)
    const dims = inspectImageDimensionsFromBuffer(parsed.buffer);
    const variants: Partial<Record<ImageVariantSize, EncodedVariantPayload>> = {};
    const contentType: 'image/webp' | 'image/png' | 'image/jpeg' =
      parsed.mimeType === 'image/png'
        ? 'image/png'
        : parsed.mimeType === 'image/webp'
        ? 'image/webp'
        : 'image/jpeg';

    for (const variant of requestedVariants) {
      const spec = IMAGE_VARIANT_TARGETS[variant];
      const target = calculateTargetDimensions(dims.width, dims.height, spec.maxWidth, spec.maxHeight);
      variants[variant] = {
        variant,
        buffer: parsed.buffer,
        width: target.width,
        height: target.height,
        contentType,
        extension: parsed.extension,
        bytes: parsed.buffer.length,
      };
    }

    return {
      naturalWidth: dims.width,
      naturalHeight: dims.height,
      variants,
    };
  }
}

export class FileCheckpointStore implements CheckpointStore {
  constructor(private readonly filePath: string) {}

  async load(): Promise<MigrationCheckpointState> {
    try {
      if (fs.existsSync(this.filePath)) {
        const raw = fs.readFileSync(this.filePath, 'utf8');
        const parsed = JSON.parse(raw);
        if (parsed && Array.isArray(parsed.completedDocKeys)) {
          return parsed as MigrationCheckpointState;
        }
      }
    } catch {
      // Ignore malformed checkpoint and initialize clean state
    }

    const now = new Date().toISOString();
    return {
      version: 1,
      startedAt: now,
      updatedAt: now,
      completedDocKeys: [],
      migratedHostTitleKeys: [],
      failedDocKeys: [],
    };
  }

  async save(state: MigrationCheckpointState): Promise<void> {
    const dir = path.dirname(this.filePath);
    if (dir && !fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    state.updatedAt = new Date().toISOString();
    fs.writeFileSync(this.filePath, JSON.stringify(state, null, 2), 'utf8');
  }
}

export class FirebaseAdminStorageUploader implements MigrationStorageUploader {
  constructor(private readonly bucket: any) {}

  async uploadVariant(params: {
    storagePath: string;
    buffer: Buffer;
    contentType: string;
    isPrivate: boolean;
    customMetadata: Record<string, string>;
  }): Promise<{ downloadUrl: string; gsUri: string }> {
    const file = this.bucket.file(params.storagePath);
    const token = crypto.randomUUID();
    await file.save(params.buffer, {
      resumable: false,
      metadata: {
        contentType: params.contentType,
        cacheControl: params.isPrivate ? 'private, max-age=0, no-store' : 'public, max-age=31536000',
        metadata: {
          ...params.customMetadata,
          firebaseStorageDownloadTokens: token,
        },
      },
    });

    const encodedPath = encodeURIComponent(params.storagePath);
    const bucketName = this.bucket.name;
    const downloadUrl = `https://firebasestorage.googleapis.com/v0/b/${bucketName}/o/${encodedPath}?alt=media&token=${token}`;
    return {
      downloadUrl,
      gsUri: `gs://${bucketName}/${params.storagePath}`,
    };
  }

  async verifyUploadedObject(params: {
    storagePath: string;
    expectedBytes: number;
  }): Promise<boolean> {
    const file = this.bucket.file(params.storagePath);
    const [exists] = await file.exists();
    if (!exists) return false;
    const [metadata] = await file.getMetadata();
    const size = Number(metadata?.size || 0);
    return size > 0 && size === params.expectedBytes;
  }

  async deleteObject(storagePath: string): Promise<void> {
    const file = this.bucket.file(storagePath);
    await file.delete({ ignoreNotFound: true });
  }
}

export function normalizeDuplicateTitleKey(hostId: unknown, title: unknown): string | null {
  const h = typeof hostId === 'string' ? hostId.trim() : '';
  const t = typeof title === 'string' ? title.trim().toLowerCase().replace(/\s+/g, ' ') : '';
  if (!h || !t) return null;
  return `${h}::${t}`;
}

export function estimateJsonByteSize(obj: unknown): number {
  return Buffer.byteLength(JSON.stringify(obj ?? null), 'utf8');
}

export async function checkListingCrossReferences(
  adminDb: any,
  listingId: string
): Promise<CrossReferenceCheckResult> {
  const bookingsSnap = await adminDb.collection('bookings').where('listingId', '==', listingId).get();
  const offersSnap = await adminDb.collection('special_offers').where('listingId', '==', listingId).get();
  const directOfferSnap = await adminDb.collection('special_offers').doc(`offer_${listingId}`).get();
  const slotsSnap = await adminDb.collection('inventory_stay_slots').where('listingId', '==', listingId).get();

  const bookingsCount = bookingsSnap?.size ?? (Array.isArray(bookingsSnap?.docs) ? bookingsSnap.docs.length : 0);
  const queryOffersCount = offersSnap?.size ?? (Array.isArray(offersSnap?.docs) ? offersSnap.docs.length : 0);
  const specialOffersCount = Math.max(queryOffersCount, directOfferSnap?.exists ? 1 : 0);
  const inventoryStaySlotsCount = slotsSnap?.size ?? (Array.isArray(slotsSnap?.docs) ? slotsSnap.docs.length : 0);

  return {
    listingId,
    bookingsCount,
    specialOffersCount,
    inventoryStaySlotsCount,
    safeToDeleteOrArchive: bookingsCount === 0 && specialOffersCount === 0 && inventoryStaySlotsCount === 0,
  };
}

function docHasInlineBase64(collection: MigratableCollection, data: Record<string, any>): boolean {
  if (collection === 'listings') {
    if (Array.isArray(data.images) && data.images.some(isInlineBase64Image)) return true;
    if (
      Array.isArray(data.labeledImages) &&
      data.labeledImages.some((item: any) => item && isInlineBase64Image(item.url))
    ) {
      return true;
    }
    if (
      Array.isArray(data.accommodations) &&
      data.accommodations.some(
        (u: any) => u && Array.isArray(u.photos) && u.photos.some(isInlineBase64Image)
      )
    ) {
      return true;
    }
    return false;
  }

  if (collection === 'activities_trips') {
    if (isInlineBase64Image(data.coverImage)) return true;
    if (Array.isArray(data.images) && data.images.some(isInlineBase64Image)) return true;
    return false;
  }

  if (collection === 'verifications') {
    return (
      isInlineBase64Image(data.docFrontPhotoUrl) ||
      isInlineBase64Image(data.docBackPhotoUrl) ||
      isInlineBase64Image(data.docPhotoUrl) ||
      isInlineBase64Image(data.utilityBillUrl)
    );
  }

  return false;
}

function docIsAlreadyMigrated(collection: MigratableCollection, data: Record<string, any>): boolean {
  if (docHasInlineBase64(collection, data)) return false;

  if (collection === 'listings') {
    const imgs = Array.isArray(data.images) ? data.images : [];
    const hasUrls = imgs.length > 0 && imgs.every(isAlreadyStorageUrl);
    const hasImageIndex =
      !Array.isArray(data.labeledImages) ||
      data.labeledImages.every((item: any) => item && !item.url && typeof item.imageIndex === 'number');
    return hasUrls && hasImageIndex && Array.isArray(data.imageMetadata) && data.imageMetadata.length > 0;
  }

  if (collection === 'activities_trips') {
    const imgs = Array.isArray(data.images) ? data.images : [];
    return (imgs.length > 0 && imgs.every(isAlreadyStorageUrl)) || isAlreadyStorageUrl(data.coverImage);
  }

  if (collection === 'verifications') {
    return Boolean(
      (data.docFrontStoragePath || isAlreadyStorageUrl(data.docFrontPhotoUrl)) &&
        !isInlineBase64Image(data.docPhotoUrl)
    );
  }

  return false;
}

async function migrateSingleImageAsset(params: {
  rawValue: string;
  category: ImageUploadCategory;
  userId: string;
  scopeId: string;
  requestedVariants: ImageVariantSize[];
  isPrivate: boolean;
  dryRun: boolean;
  processor: ServerImageProcessor;
  uploader?: MigrationStorageUploader;
  sha1Cache: Map<string, { metadata: ImageStorageMetadata; storagePaths: string[]; projectedBytes: number }>;
  createdStoragePaths: string[];
}): Promise<{
  url: string;
  storagePath: string;
  metadata?: ImageStorageMetadata;
  decodedUnique: boolean;
  deduplicatedHit: boolean;
  variantsUploaded: number;
  projectedStorageBytes: number;
}> {
  if (isAlreadyStorageUrl(params.rawValue)) {
    return {
      url: params.rawValue,
      storagePath: '',
      decodedUnique: false,
      deduplicatedHit: false,
      variantsUploaded: 0,
      projectedStorageBytes: 0,
    };
  }

  const parsed = parseBase64DataUri(params.rawValue);
  if (!parsed) {
    return {
      url: params.rawValue,
      storagePath: '',
      decodedUnique: false,
      deduplicatedHit: false,
      variantsUploaded: 0,
      projectedStorageBytes: 0,
    };
  }

  const existing = params.sha1Cache.get(parsed.sha1);
  if (existing) {
    const primaryStoragePath =
      existing.metadata.storagePaths.full ||
      existing.metadata.storagePaths.gallery ||
      existing.metadata.storagePaths.card ||
      '';
    return {
      url: existing.metadata.url,
      storagePath: primaryStoragePath,
      metadata: existing.metadata,
      decodedUnique: false,
      deduplicatedHit: true,
      variantsUploaded: 0,
      projectedStorageBytes: 0,
    };
  }

  const processed = await params.processor.processVariants(parsed, params.requestedVariants);
  const imageId = `mig_${parsed.sha1.slice(0, 12)}`;
  const uploadedAt = new Date().toISOString();
  const variantsMap: ImageVariantsMap = {};
  const storagePathsMap: Partial<Record<ImageVariantSize, string>> = {};
  let projectedBytes = 0;
  let variantsUploaded = 0;
  const assetPaths: string[] = [];

  for (const variantName of params.requestedVariants) {
    const vPayload = processed.variants[variantName];
    if (!vPayload) continue;

    const storagePath = buildStorageObjectPath({
      category: params.category,
      userId: params.userId,
      scopeId: params.scopeId,
      imageId,
      variant: variantName,
      extension: vPayload.extension,
    });

    projectedBytes += vPayload.bytes;
    storagePathsMap[variantName] = storagePath;
    assetPaths.push(storagePath);

    if (params.dryRun) {
      variantsMap[variantName] = `https://storage.googleapis.com/dry-run/${storagePath}`;
      continue;
    }

    if (!params.uploader) {
      throw new Error('Storage uploader is required when dryRun is false.');
    }

    const uploaded = await params.uploader.uploadVariant({
      storagePath,
      buffer: vPayload.buffer,
      contentType: vPayload.contentType,
      isPrivate: params.isPrivate,
      customMetadata: {
        userId: params.userId,
        scopeId: params.scopeId,
        variant: variantName,
        sha1: parsed.sha1,
        visibility: params.isPrivate ? 'private_kyc' : 'public_catalog',
        migratedAt: uploadedAt,
      },
    });
    params.createdStoragePaths.push(storagePath);

    const verified = await params.uploader.verifyUploadedObject({
      storagePath,
      downloadUrl: uploaded.downloadUrl,
      expectedBytes: vPayload.bytes,
    });
    if (!verified) {
      throw new Error(`Read-back verification failed for uploaded object "${storagePath}".`);
    }

    variantsMap[variantName] = uploaded.downloadUrl;
    variantsUploaded++;
  }

  const canonicalUrl =
    variantsMap.gallery ||
    variantsMap.full ||
    variantsMap.card ||
    variantsMap.thumbnail ||
    '';

  const metadata: ImageStorageMetadata = {
    id: imageId,
    url: canonicalUrl,
    variants: variantsMap,
    storagePaths: storagePathsMap,
    contentType: processed.variants[params.requestedVariants[0]]?.contentType || 'image/webp',
    width: processed.naturalWidth,
    height: processed.naturalHeight,
    originalBytes: parsed.buffer.length,
    totalUploadedBytes: projectedBytes,
    uploadedAt,
    isPrivate: params.isPrivate,
  };

  params.sha1Cache.set(parsed.sha1, {
    metadata,
    storagePaths: assetPaths,
    projectedBytes,
  });

  const primaryStoragePath =
    storagePathsMap.full || storagePathsMap.gallery || storagePathsMap.card || assetPaths[0] || '';

  return {
    url: canonicalUrl,
    storagePath: primaryStoragePath,
    metadata,
    decodedUnique: true,
    deduplicatedHit: false,
    variantsUploaded,
    projectedStorageBytes: projectedBytes,
  };
}

export async function runBase64ImageMigration(
  options: RunImageMigrationOptions
): Promise<ImageMigrationSummary> {
  const dryRun = options.dryRun !== false; // Safe default: true
  const batchSize = Math.min(Math.max(options.batchSize ?? 5, 1), 25);
  const collections: MigratableCollection[] =
    options.collections && options.collections.length > 0
      ? options.collections
      : ['listings', 'activities_trips', 'verifications'];
  const processor = options.imageProcessor ?? new DefaultNodeImageProcessor();
  const resumeFromCheckpoint = options.resumeFromCheckpoint !== false;
  const skipDuplicateHostTitles = options.skipDuplicateHostTitles !== false;

  const checkpoint: MigrationCheckpointState = options.checkpointStore
    ? await options.checkpointStore.load()
    : {
        version: 1,
        startedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        completedDocKeys: [],
        migratedHostTitleKeys: [],
        failedDocKeys: [],
      };

  const completedSet = new Set<string>(resumeFromCheckpoint ? checkpoint.completedDocKeys : []);
  const seenHostTitleMap = new Map<string, string>();
  if (resumeFromCheckpoint) {
    checkpoint.migratedHostTitleKeys.forEach((k) => {
      const [keyPart, docIdPart] = k.split('=>');
      if (keyPart) seenHostTitleMap.set(keyPart, docIdPart || 'checkpoint');
    });
  }

  const summary: ImageMigrationSummary = {
    dryRun,
    batchSize,
    collections,
    scannedDocs: 0,
    migratedOrPlannedDocs: 0,
    skippedAlreadyMigrated: 0,
    skippedShowcase: 0,
    skippedDuplicate: 0,
    skippedNoBase64: 0,
    skippedCheckpoint: 0,
    failedDocs: 0,
    totalBeforeBytes: 0,
    totalAfterBytes: 0,
    totalBytesSaved: 0,
    totalUniqueImagesDecoded: 0,
    totalDuplicatesDeduplicated: 0,
    totalStorageBytesProjected: 0,
    records: [],
  };

  for (const coll of collections) {
    const snap = await options.adminDb.collection(coll).get();
    const docs: any[] = snap?.docs || [];
    const limitedDocs =
      typeof options.maxDocsPerCollection === 'number' && options.maxDocsPerCollection > 0
        ? docs.slice(0, options.maxDocsPerCollection)
        : docs;

    // Sort listings deterministically by createdAt ascending so original listing is migrated first and duplicate retry is skipped
    const orderedDocs = [...limitedDocs].sort((a, b) => {
      const aData = a.data() || {};
      const bData = b.data() || {};
      const aTs = String(aData.createdAt || '');
      const bTs = String(bData.createdAt || '');
      return aTs.localeCompare(bTs);
    });

    for (let offset = 0; offset < orderedDocs.length; offset += batchSize) {
      const batch = orderedDocs.slice(offset, offset + batchSize);

      for (const docSnap of batch) {
        const docId = docSnap.id;
        const data = docSnap.data() || {};
        const docKey = `${coll}/${docId}`;
        const beforeBytes = estimateJsonByteSize(data);

        summary.scannedDocs++;
        summary.totalBeforeBytes += beforeBytes;

        if (completedSet.has(docKey)) {
          summary.skippedCheckpoint++;
          summary.totalAfterBytes += beforeBytes;
          summary.records.push({
            collection: coll,
            docId,
            status: 'skipped_checkpoint',
            beforeBytes,
            afterBytes: beforeBytes,
            bytesSaved: 0,
            uniqueImagesDecoded: 0,
            duplicateImagesDeduplicated: 0,
            uploadedVariantsCount: 0,
            totalStorageBytesProjected: 0,
            createdStoragePaths: [],
          });
          continue;
        }

        if (isShowcaseListingId(docId)) {
          summary.skippedShowcase++;
          summary.totalAfterBytes += beforeBytes;
          summary.records.push({
            collection: coll,
            docId,
            status: 'skipped_showcase',
            reason: 'Showcase mock ID excluded from migration.',
            beforeBytes,
            afterBytes: beforeBytes,
            bytesSaved: 0,
            uniqueImagesDecoded: 0,
            duplicateImagesDeduplicated: 0,
            uploadedVariantsCount: 0,
            totalStorageBytesProjected: 0,
            createdStoragePaths: [],
          });
          continue;
        }

        if (coll === 'listings' && skipDuplicateHostTitles) {
          const dupKey = normalizeDuplicateTitleKey(data.hostId, data.title);
          if (dupKey && seenHostTitleMap.has(dupKey)) {
            const firstDocId = seenHostTitleMap.get(dupKey);
            summary.skippedDuplicate++;
            summary.totalAfterBytes += beforeBytes;
            summary.records.push({
              collection: coll,
              docId,
              status: 'skipped_duplicate',
              reason: `Suspected duplicate listing of ${firstDocId} for host ${data.hostId}.`,
              beforeBytes,
              afterBytes: beforeBytes,
              bytesSaved: 0,
              uniqueImagesDecoded: 0,
              duplicateImagesDeduplicated: 0,
              uploadedVariantsCount: 0,
              totalStorageBytesProjected: 0,
              createdStoragePaths: [],
              duplicateOfDocId: firstDocId,
            });
            continue;
          }
          if (dupKey) {
            seenHostTitleMap.set(dupKey, docId);
            checkpoint.migratedHostTitleKeys.push(`${dupKey}=>${docId}`);
          }
        }

        if (docIsAlreadyMigrated(coll, data)) {
          summary.skippedAlreadyMigrated++;
          summary.totalAfterBytes += beforeBytes;
          summary.records.push({
            collection: coll,
            docId,
            status: 'skipped_already_migrated',
            beforeBytes,
            afterBytes: beforeBytes,
            bytesSaved: 0,
            uniqueImagesDecoded: 0,
            duplicateImagesDeduplicated: 0,
            uploadedVariantsCount: 0,
            totalStorageBytesProjected: 0,
            createdStoragePaths: [],
          });
          continue;
        }

        if (!docHasInlineBase64(coll, data)) {
          summary.skippedNoBase64++;
          summary.totalAfterBytes += beforeBytes;
          summary.records.push({
            collection: coll,
            docId,
            status: 'skipped_no_base64',
            beforeBytes,
            afterBytes: beforeBytes,
            bytesSaved: 0,
            uniqueImagesDecoded: 0,
            duplicateImagesDeduplicated: 0,
            uploadedVariantsCount: 0,
            totalStorageBytesProjected: 0,
            createdStoragePaths: [],
          });
          continue;
        }

        const createdStoragePaths: string[] = [];
        const sha1Cache = new Map<
          string,
          { metadata: ImageStorageMetadata; storagePaths: string[]; projectedBytes: number }
        >();
        let uniqueImagesDecoded = 0;
        let duplicateImagesDeduplicated = 0;
        let uploadedVariantsCount = 0;
        let totalStorageBytesProjected = 0;

        try {
          let updates: Record<string, any> = {};

          if (coll === 'listings') {
            const ownerId = String(data.hostId || 'unknown_host');
            const sourcePairs: Array<{ url: string; label?: string }> = [];

            if (Array.isArray(data.labeledImages) && data.labeledImages.length > 0) {
              data.labeledImages.forEach((entry: LabeledMediaReference, idx: number) => {
                const rawUrl =
                  entry?.url ||
                  (typeof entry?.imageIndex === 'number' ? data.images?.[entry.imageIndex] : data.images?.[idx]) ||
                  '';
                if (rawUrl) {
                  sourcePairs.push({ url: rawUrl, label: entry?.label });
                }
              });
            } else if (Array.isArray(data.images)) {
              data.images.forEach((rawUrl: string) => {
                if (rawUrl) sourcePairs.push({ url: rawUrl });
              });
            }

            const migratedPhotos: Array<{ url: string; label?: string; metadata?: ImageStorageMetadata }> = [];
            for (const pair of sourcePairs) {
              const res = await migrateSingleImageAsset({
                rawValue: pair.url,
                category: 'listings',
                userId: ownerId,
                scopeId: docId,
                requestedVariants: ['thumbnail', 'card', 'gallery', 'full'],
                isPrivate: false,
                dryRun,
                processor,
                uploader: options.storageUploader,
                sha1Cache,
                createdStoragePaths,
              });
              if (res.decodedUnique) uniqueImagesDecoded++;
              if (res.deduplicatedHit) duplicateImagesDeduplicated++;
              uploadedVariantsCount += res.variantsUploaded;
              totalStorageBytesProjected += res.projectedStorageBytes;
              migratedPhotos.push({
                url: res.url,
                label: pair.label,
                metadata: res.metadata,
              });
            }

            const deduped = deduplicateListingMedia(migratedPhotos);

            let migratedUnits = data.accommodations;
            if (Array.isArray(data.accommodations)) {
              migratedUnits = [];
              for (const unit of data.accommodations) {
                if (!unit || !Array.isArray(unit.photos)) {
                  migratedUnits.push(unit);
                  continue;
                }
                const nextUnitPhotos: string[] = [];
                for (const uPhoto of unit.photos) {
                  const res = await migrateSingleImageAsset({
                    rawValue: uPhoto,
                    category: 'listings',
                    userId: ownerId,
                    scopeId: `${docId}_unit_${unit.id || 'default'}`,
                    requestedVariants: ['thumbnail', 'card', 'gallery', 'full'],
                    isPrivate: false,
                    dryRun,
                    processor,
                    uploader: options.storageUploader,
                    sha1Cache,
                    createdStoragePaths,
                  });
                  if (res.decodedUnique) uniqueImagesDecoded++;
                  if (res.deduplicatedHit) duplicateImagesDeduplicated++;
                  uploadedVariantsCount += res.variantsUploaded;
                  totalStorageBytesProjected += res.projectedStorageBytes;
                  if (res.url) nextUnitPhotos.push(res.url);
                }
                migratedUnits.push({ ...unit, photos: nextUnitPhotos });
              }
            }

            updates = {
              images: deduped.images,
              labeledImages: deduped.labeledImages,
              ...(deduped.imageMetadata && deduped.imageMetadata.length > 0
                ? { imageMetadata: deduped.imageMetadata }
                : {}),
              ...(deduped.imageMetadata?.[0]?.variants
                ? { primaryImageVariants: deduped.imageMetadata[0].variants }
                : {}),
              ...(Array.isArray(migratedUnits) ? { accommodations: migratedUnits } : {}),
              imageMigrationBackup: {
                migratedAt: new Date().toISOString(),
                previousPayloadBytes: beforeBytes,
                createdStoragePaths,
                uniqueHashes: Array.from(sha1Cache.keys()),
              },
            };
          } else if (coll === 'activities_trips') {
            const ownerId = String(data.hostId || 'unknown_host');
            const nextImages: string[] = [];
            const nextMetadata: ImageStorageMetadata[] = Array.isArray(data.imageMetadata)
              ? [...data.imageMetadata]
              : [];

            for (const rawUrl of Array.isArray(data.images) ? data.images : []) {
              const res = await migrateSingleImageAsset({
                rawValue: rawUrl,
                category: 'activities',
                userId: ownerId,
                scopeId: docId,
                requestedVariants: ['thumbnail', 'card', 'gallery', 'full'],
                isPrivate: false,
                dryRun,
                processor,
                uploader: options.storageUploader,
                sha1Cache,
                createdStoragePaths,
              });
              if (res.decodedUnique) uniqueImagesDecoded++;
              if (res.deduplicatedHit) duplicateImagesDeduplicated++;
              uploadedVariantsCount += res.variantsUploaded;
              totalStorageBytesProjected += res.projectedStorageBytes;
              if (res.url && !nextImages.includes(res.url)) {
                nextImages.push(res.url);
                if (res.metadata) nextMetadata.push(res.metadata);
              }
            }

            let nextCover = data.coverImage;
            if (isInlineBase64Image(data.coverImage)) {
              const coverRes = await migrateSingleImageAsset({
                rawValue: data.coverImage,
                category: 'activities',
                userId: ownerId,
                scopeId: docId,
                requestedVariants: ['thumbnail', 'card', 'gallery', 'full'],
                isPrivate: false,
                dryRun,
                processor,
                uploader: options.storageUploader,
                sha1Cache,
                createdStoragePaths,
              });
              if (coverRes.decodedUnique) uniqueImagesDecoded++;
              if (coverRes.deduplicatedHit) duplicateImagesDeduplicated++;
              uploadedVariantsCount += coverRes.variantsUploaded;
              totalStorageBytesProjected += coverRes.projectedStorageBytes;
              nextCover = coverRes.url;
            } else if (!nextCover && nextImages[0]) {
              nextCover = nextImages[0];
            }

            updates = {
              images: nextImages,
              ...(nextCover ? { coverImage: nextCover } : {}),
              ...(nextMetadata.length > 0 ? { imageMetadata: nextMetadata } : {}),
              imageMigrationBackup: {
                migratedAt: new Date().toISOString(),
                previousPayloadBytes: beforeBytes,
                createdStoragePaths,
                uniqueHashes: Array.from(sha1Cache.keys()),
              },
            };
          } else if (coll === 'verifications') {
            const ownerId = String(data.userId || docId);
            const verifUpdates: Record<string, any> = {};

            for (const [fieldKey, pathKey, metaKey] of [
              ['docFrontPhotoUrl', 'docFrontStoragePath', 'docFrontMetadata'],
              ['docBackPhotoUrl', 'docBackStoragePath', 'docBackMetadata'],
              ['utilityBillUrl', 'utilityBillStoragePath', 'utilityBillMetadata'],
            ] as const) {
              const val = data[fieldKey];
              if (isInlineBase64Image(val)) {
                const res = await migrateSingleImageAsset({
                  rawValue: val,
                  category: 'verifications',
                  userId: ownerId,
                  scopeId: docId,
                  requestedVariants: ['thumbnail', 'full'],
                  isPrivate: true,
                  dryRun,
                  processor,
                  uploader: options.storageUploader,
                  sha1Cache,
                  createdStoragePaths,
                });
                if (res.decodedUnique) uniqueImagesDecoded++;
                if (res.deduplicatedHit) duplicateImagesDeduplicated++;
                uploadedVariantsCount += res.variantsUploaded;
                totalStorageBytesProjected += res.projectedStorageBytes;
                verifUpdates[fieldKey] = res.storagePath;
                verifUpdates[pathKey] = res.storagePath;
                if (res.metadata) verifUpdates[metaKey] = res.metadata;
              }
            }

            // Remove legacy duplicate docPhotoUrl base64 if present
            if (isInlineBase64Image(data.docPhotoUrl)) {
              const res = await migrateSingleImageAsset({
                rawValue: data.docPhotoUrl,
                category: 'verifications',
                userId: ownerId,
                scopeId: docId,
                requestedVariants: ['thumbnail', 'full'],
                isPrivate: true,
                dryRun,
                processor,
                uploader: options.storageUploader,
                sha1Cache,
                createdStoragePaths,
              });
              if (res.decodedUnique) uniqueImagesDecoded++;
              if (res.deduplicatedHit) duplicateImagesDeduplicated++;
              uploadedVariantsCount += res.variantsUploaded;
              totalStorageBytesProjected += res.projectedStorageBytes;
              verifUpdates.docPhotoUrl = verifUpdates.docFrontStoragePath || res.storagePath;
              if (!verifUpdates.docFrontStoragePath) {
                verifUpdates.docFrontStoragePath = res.storagePath;
              }
            }

            updates = {
              ...verifUpdates,
              imageMigrationBackup: {
                migratedAt: new Date().toISOString(),
                previousPayloadBytes: beforeBytes,
                createdStoragePaths,
                uniqueHashes: Array.from(sha1Cache.keys()),
              },
            };
          }

          const simulatedAfterDoc = { ...data, ...updates };
          const afterBytes = estimateJsonByteSize(simulatedAfterDoc);
          const bytesSaved = Math.max(0, beforeBytes - afterBytes);

          if (!dryRun) {
            await options.adminDb.collection(coll).doc(docId).update(updates);
            completedSet.add(docKey);
            checkpoint.completedDocKeys.push(docKey);
            if (options.checkpointStore) {
              await options.checkpointStore.save(checkpoint);
            }
          }

          summary.migratedOrPlannedDocs++;
          summary.totalAfterBytes += afterBytes;
          summary.totalBytesSaved += bytesSaved;
          summary.totalUniqueImagesDecoded += uniqueImagesDecoded;
          summary.totalDuplicatesDeduplicated += duplicateImagesDeduplicated;
          summary.totalStorageBytesProjected += totalStorageBytesProjected;

          summary.records.push({
            collection: coll,
            docId,
            status: dryRun ? 'dry_run_planned' : 'migrated',
            beforeBytes,
            afterBytes,
            bytesSaved,
            uniqueImagesDecoded,
            duplicateImagesDeduplicated,
            uploadedVariantsCount,
            totalStorageBytesProjected,
            createdStoragePaths,
          });
        } catch (err: any) {
          // Roll back any Storage objects created during this failed document attempt
          if (!dryRun && options.storageUploader?.deleteObject) {
            for (const p of createdStoragePaths) {
              await options.storageUploader.deleteObject(p).catch(() => {});
            }
          }

          const errMsg = err instanceof Error ? err.message : String(err);
          summary.failedDocs++;
          summary.totalAfterBytes += beforeBytes;
          checkpoint.failedDocKeys.push({
            key: docKey,
            error: errMsg,
            timestamp: new Date().toISOString(),
          });
          if (!dryRun && options.checkpointStore) {
            await options.checkpointStore.save(checkpoint);
          }

          summary.records.push({
            collection: coll,
            docId,
            status: 'failed',
            reason: errMsg,
            beforeBytes,
            afterBytes: beforeBytes,
            bytesSaved: 0,
            uniqueImagesDecoded,
            duplicateImagesDeduplicated,
            uploadedVariantsCount,
            totalStorageBytesProjected,
            createdStoragePaths: [],
          });
        }
      }
    }
  }

  return summary;
}
