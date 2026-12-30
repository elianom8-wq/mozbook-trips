import { describe, it, expect, vi, beforeEach } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import fs from 'fs';
import path from 'path';

const mockGetDoc = vi.fn();
const mockOnSnapshot = vi.fn();
const mockDoc = vi.fn((_db: unknown, col: string, id: string) => ({ path: `${col}/${id}` }));
const mockCollection = vi.fn((_db: unknown, col: string) => ({ path: col }));
const mockQuery = vi.fn((...args: unknown[]) => ({ args }));
const mockWhere = vi.fn((field: string, op: string, val: unknown) => ({ field, op, val }));
const mockLimit = vi.fn((n: number) => ({ limit: n }));

vi.mock('firebase/firestore', async (importOriginal) => {
  const actual = await importOriginal<typeof import('firebase/firestore')>();
  return {
    ...actual,
    doc: (...args: Parameters<typeof mockDoc>) => mockDoc(...args),
    getDoc: (...args: Parameters<typeof mockGetDoc>) => mockGetDoc(...args),
    collection: (...args: Parameters<typeof mockCollection>) => mockCollection(...args),
    query: (...args: Parameters<typeof mockQuery>) => mockQuery(...args),
    where: (...args: Parameters<typeof mockWhere>) => mockWhere(...args),
    limit: (...args: Parameters<typeof mockLimit>) => mockLimit(...args),
    onSnapshot: (...args: Parameters<typeof mockOnSnapshot>) => mockOnSnapshot(...args),
  };
});

import {
  buildImageSrcSet,
  ImageStorageMetadata,
  normalizeListingGallery,
  resolveListingImageUrl,
} from '../../src/services/imageOptimizationService';
import {
  getListingByIdWithStatus,
  subscribeToListings,
  toListingCardSummary,
} from '../../src/services/listingService';
import ListingCard from '../../src/components/ListingCard';

function readSrc(relPath: string): string {
  return fs.readFileSync(path.resolve(process.cwd(), relPath), 'utf8');
}

const makeSampleMeta = (id: string, base: string): ImageStorageMetadata => ({
  id,
  url: `${base}/gallery.webp`,
  variants: {
    thumbnail: `${base}/thumb.webp`,
    card: `${base}/card.webp`,
    gallery: `${base}/gallery.webp`,
    full: `${base}/full.webp`,
  },
  storagePaths: {
    thumbnail: `listings/u1/l1/${id}_thumb.webp`,
    card: `listings/u1/l1/${id}_card.webp`,
    gallery: `listings/u1/l1/${id}_gallery.webp`,
    full: `listings/u1/l1/${id}_full.webp`,
  },
  contentType: 'image/webp',
  width: 1920,
  height: 1080,
  originalBytes: 1200000,
  totalUploadedBytes: 180000,
  uploadedAt: '2026-12-01T00:00:00.000Z',
});

describe('Phase 1: Listing Details, Lightweight Subscriptions & Responsive Image Rendering', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('1. Gallery normalization & deduplicated/legacy compatibility', () => {
    it('resolves deduplicated labeledImages ({ imageIndex, label }) via listing.images[] without undefined URLs', () => {
      const meta0 = makeSampleMeta('img0', 'https://cdn.example.com/0');
      const meta1 = makeSampleMeta('img1', 'https://cdn.example.com/1');

      const gallery = normalizeListingGallery({
        images: [meta0.url, meta1.url],
        labeledImages: [
          { imageIndex: 1, label: 'Ocean Deck' },
          { imageIndex: 0, label: 'Master Suite' },
        ],
        imageMetadata: [meta0, meta1],
      });

      expect(gallery).toHaveLength(2);
      expect(gallery[0].url).toBe('https://cdn.example.com/1/gallery.webp');
      expect(gallery[0].label).toBe('Ocean Deck');
      expect(gallery[0].variants?.card).toBe('https://cdn.example.com/1/card.webp');
      expect(gallery[1].url).toBe('https://cdn.example.com/0/gallery.webp');
      expect(gallery[1].label).toBe('Master Suite');
      expect(gallery[1].variants?.gallery).toBe('https://cdn.example.com/0/gallery.webp');
    });

    it('supports legacy labeledImages[{ url, label }] and legacy bare images[] records', () => {
      const legacyLabeled = normalizeListingGallery({
        images: ['https://legacy.example.com/a.jpg', 'https://legacy.example.com/b.jpg'],
        labeledImages: [
          { url: 'https://legacy.example.com/b.jpg', label: 'Infinity Pool' },
          { url: 'https://legacy.example.com/a.jpg', label: 'Garden' },
        ],
      });
      expect(legacyLabeled.map((g) => ({ url: g.url, label: g.label }))).toEqual([
        { url: 'https://legacy.example.com/b.jpg', label: 'Infinity Pool' },
        { url: 'https://legacy.example.com/a.jpg', label: 'Garden' },
      ]);

      const bareImages = normalizeListingGallery({
        images: ['https://legacy.example.com/1.jpg', 'https://legacy.example.com/2.jpg'],
      });
      expect(bareImages.map((g) => ({ url: g.url, label: g.label }))).toEqual([
        { url: 'https://legacy.example.com/1.jpg', label: 'Main View' },
        { url: 'https://legacy.example.com/2.jpg', label: 'Lounge' },
      ]);
    });

    it('matches compacted imageMetadata by URL when legacy & optimized photos are mixed, and drops empty URLs', () => {
      const metaOptimized = makeSampleMeta('imgOpt', 'https://cdn.example.com/opt');
      const gallery = normalizeListingGallery({
        images: ['https://legacy.example.com/raw.jpg', metaOptimized.url],
        labeledImages: [
          { imageIndex: 0, label: 'Legacy Front' },
          { imageIndex: 1, label: 'Optimized Lounge' },
          { imageIndex: 99, label: 'Broken Ref' },
        ],
        // Note: compacted array as saved by deduplicateListingMedia when first item lacked metadata
        imageMetadata: [metaOptimized],
      });

      expect(gallery).toHaveLength(2);
      expect(gallery[0].url).toBe('https://legacy.example.com/raw.jpg');
      expect(gallery[0].variants).toBeUndefined();
      expect(gallery[1].url).toBe(metaOptimized.url);
      expect(gallery[1].variants?.card).toBe('https://cdn.example.com/opt/card.webp');
    });

    it('handles missing/empty images safely without producing broken/undefined entries', () => {
      expect(normalizeListingGallery(null)).toEqual([]);
      expect(normalizeListingGallery({ images: ['', '   '], labeledImages: [] })).toEqual([]);
      expect(
        normalizeListingGallery({
          images: ['https://valid.example.com/photo.jpg'],
          labeledImages: [{ imageIndex: 99, label: 'Invalid index' }],
        })
      ).toEqual([
        expect.objectContaining({
          url: 'https://valid.example.com/photo.jpg',
          label: 'Main View',
        }),
      ]);
    });
  });

  describe('2. Responsive image resolution & ListingCard rendering', () => {
    it('resolves card vs gallery variants and gracefully falls back for legacy images', () => {
      const meta = makeSampleMeta('v1', 'https://cdn.example.com/v1');

      expect(resolveListingImageUrl({ variants: meta.variants, url: meta.url }, 'card')).toBe(
        'https://cdn.example.com/v1/card.webp'
      );
      expect(resolveListingImageUrl({ variants: meta.variants, url: meta.url }, 'gallery')).toBe(
        'https://cdn.example.com/v1/gallery.webp'
      );
      expect(
        resolveListingImageUrl({ variants: { thumbnail: 'https://cdn.example.com/t.webp' } }, 'gallery')
      ).toBe('https://cdn.example.com/t.webp');
      expect(
        resolveListingImageUrl({ images: ['', 'https://legacy.example.com/fallback.jpg'] }, 'card')
      ).toBe('https://legacy.example.com/fallback.jpg');
    });

    it('builds valid srcSet strings and returns undefined when variants are absent', () => {
      const meta = makeSampleMeta('s1', 'https://cdn.example.com/s1');
      expect(buildImageSrcSet(meta.variants)).toBe(
        'https://cdn.example.com/s1/thumb.webp 320w, https://cdn.example.com/s1/card.webp 640w, https://cdn.example.com/s1/gallery.webp 1600w, https://cdn.example.com/s1/full.webp 1920w'
      );
      expect(buildImageSrcSet(undefined)).toBeUndefined();
      expect(buildImageSrcSet({})).toBeUndefined();
    });

    it('renders ListingCard with responsive card src/srcSet and missing-image fallback', () => {
      const meta = makeSampleMeta('card1', 'https://cdn.example.com/c1');

      const withVariantsHtml = renderToStaticMarkup(
        React.createElement(
          MemoryRouter,
          null,
          React.createElement(ListingCard, {
            id: 'l1',
            title: 'Tofo Ocean Villa',
            location: 'Praia do Tofo, Inhambane',
            price: 6500,
            rating: 4.8,
            image: meta.url,
            imageVariants: meta.variants,
          })
        )
      );
      expect(withVariantsHtml).toContain('src="https://cdn.example.com/c1/card.webp"');
      expect(withVariantsHtml).toContain('srcSet="https://cdn.example.com/c1/thumb.webp 320w, https://cdn.example.com/c1/card.webp 640w');

      const noPhotoHtml = renderToStaticMarkup(
        React.createElement(
          MemoryRouter,
          null,
          React.createElement(ListingCard, {
            id: 'l2',
            title: 'No Photo Villa',
            location: 'Maputo',
            price: 4000,
            rating: 0,
            image: '',
          })
        )
      );
      expect(noPhotoHtml).toContain('No photo uploaded');
      expect(noPhotoHtml).not.toContain('<img');
    });
  });

  describe('3. getListingByIdWithStatus error & status classification', () => {
    it('returns status: ok for published and owner-readable unpublished listings', async () => {
      mockGetDoc.mockResolvedValueOnce({
        exists: () => true,
        id: 'prop-123',
        data: () => ({ title: 'Spanish Villa', status: 'published', price: 5000, hostId: 'h1' }),
      });

      const okRes = await getListingByIdWithStatus('prop-123');
      expect(okRes.status).toBe('ok');
      expect(okRes.listing?.id).toBe('prop-123');
    });

    it('returns status: not_found for missing documents and showcase mock IDs', async () => {
      const showcaseRes = await getListingByIdWithStatus('mock-1');
      expect(showcaseRes).toEqual({ listing: null, status: 'not_found' });
      expect(mockGetDoc).not.toHaveBeenCalled();

      mockGetDoc.mockResolvedValueOnce({ exists: () => false });
      const missingRes = await getListingByIdWithStatus('missing-id');
      expect(missingRes).toEqual({ listing: null, status: 'not_found' });
    });

    it('distinguishes permission-denied from not_found without exposing internal DB details', async () => {
      mockGetDoc.mockRejectedValueOnce({
        code: 'permission-denied',
        message: '7 PERMISSION_DENIED: Missing or insufficient permissions on projects/hip-graph/databases/...',
      });

      const res = await getListingByIdWithStatus('unpublished-123');
      expect(res.status).toBe('permission_denied');
      expect(res.listing).toBeNull();
      expect(res.error).not.toContain('hip-graph');
      expect(res.error).not.toContain('PERMISSION_DENIED');
    });

    it('classifies Firestore quota, payload-size, and network errors cleanly without leaking internal metrics', async () => {
      mockGetDoc.mockRejectedValueOnce({
        code: 'resource-exhausted',
        message: "429 Quota exceeded for quota metric 'Free daily read units per project'",
      });
      const quotaRes = await getListingByIdWithStatus('q-1');
      expect(quotaRes.status).toBe('error');
      expect(quotaRes.errorKind).toBe('quota');
      expect(quotaRes.error).not.toContain('quota metric');

      mockGetDoc.mockRejectedValueOnce({
        code: 'unavailable',
        message: 'Failed to get document because the client is offline.',
      });
      const netRes = await getListingByIdWithStatus('net-1');
      expect(netRes.status).toBe('error');
      expect(netRes.errorKind).toBe('network');

      mockGetDoc.mockRejectedValueOnce({
        code: 'resource-exhausted',
        message: 'Received message larger than max (8432348 vs. 4194304)',
      });
      const sizeRes = await getListingByIdWithStatus('big-1');
      expect(sizeRes.status).toBe('error');
      expect(sizeRes.errorKind).toBe('payload_too_large');
    });
  });

  describe('4. Lightweight listing projection & subscriptions on Home / Discover', () => {
    it('toListingCardSummary picks primary card variant via labeledImages index and strips heavy secondary arrays', () => {
      const meta0 = makeSampleMeta('m0', 'https://cdn.example.com/m0');
      const meta1 = makeSampleMeta('m1', 'https://cdn.example.com/m1');

      const summary = toListingCardSummary('doc-abc', {
        title: 'Bazaruto Villa',
        description: 'A'.repeat(400),
        location: 'Vilankulo, Inhambane',
        city: 'Vilankulo',
        province: 'Inhambane',
        residenceType: 'beachfront residence',
        category: 'beachfront residence',
        maxGuests: 6,
        price: 12000,
        rating: 4.9,
        status: 'published',
        images: [meta0.url, meta1.url],
        labeledImages: [{ imageIndex: 1, label: 'Cover' }],
        imageMetadata: [meta0, meta1],
        accommodations: [{ id: 'u1', photos: ['https://heavy.example.com/unit.jpg'] }],
        nearbyPlaces: [{ name: 'Should strip' }],
      });

      expect(summary.images).toEqual(['https://cdn.example.com/m1/card.webp']);
      expect(summary.primaryImageVariants?.card).toBe('https://cdn.example.com/m1/card.webp');
      expect(summary.imageMetadata).toHaveLength(1);
      expect(summary.description.length).toBeLessThanOrEqual(240);
      expect(summary.accommodations).toBeUndefined();
      expect(summary.nearbyPlaces).toBeUndefined();
      expect(summary.city).toBe('Vilankulo');
      expect(summary.province).toBe('Inhambane');
      expect(summary.maxGuests).toBe(6);
    });

    it('subscribeToListings supports lightweight: true projection and forwards subscription errors to onError', () => {
      const unsubSpy = vi.fn();
      mockOnSnapshot.mockImplementationOnce((_q: unknown, onNext: Function) => {
        onNext({
          docs: [
            {
              id: 'l-pub',
              data: () => ({
                title: 'Published Villa',
                status: 'published',
                price: 5000,
                images: ['https://cdn.example.com/a.webp', 'https://cdn.example.com/b.webp'],
                accommodations: [{ id: 'u1', photos: ['https://cdn.example.com/u1.webp'] }],
              }),
            },
          ],
        });
        return unsubSpy;
      });

      const received: any[] = [];
      const unsub = subscribeToListings((items) => received.push(...items), {
        lightweight: true,
      });

      expect(received).toHaveLength(1);
      expect(received[0].images).toEqual(['https://cdn.example.com/a.webp']);
      expect(received[0].accommodations).toBeUndefined();
      unsub();
      expect(unsubSpy).toHaveBeenCalledTimes(1);

      const errSpy = vi.fn();
      mockOnSnapshot.mockImplementationOnce((_q: unknown, _onNext: Function, onErr: Function) => {
        onErr(new Error('Quota exceeded'));
        return vi.fn();
      });
      subscribeToListings(() => {}, { lightweight: true, onError: errSpy });
      expect(errSpy).toHaveBeenCalledTimes(1);
    });

    it('Home.tsx, Discover.tsx, and ListingDetails.tsx wire lightweight subscriptions, getListingByIdWithStatus, and gallery helpers', () => {
      const homeSrc = readSrc('src/pages/Home.tsx');
      const discoverSrc = readSrc('src/pages/Discover.tsx');
      const detailsSrc = readSrc('src/pages/ListingDetails.tsx');

      expect(homeSrc).toContain('lightweight: true');
      expect(homeSrc).toContain('resolveListingImageUrl(');
      expect(discoverSrc).toContain('lightweight: true');
      expect(discoverSrc).toContain('resolveListingImageUrl(');
      expect(readSrc('src/components/DiscoverCards.tsx')).toContain('buildImageSrcSet(');

      expect(detailsSrc).toContain('getListingByIdWithStatus');
      expect(detailsSrc).not.toContain('getListingById(');
      expect(detailsSrc).toContain('normalizeListingGallery');
      expect(detailsSrc).toContain('resolveListingImageUrl');
      expect(detailsSrc).toContain('buildImageSrcSet');
      expect(detailsSrc).toContain("fetchStatus === 'permission_denied'");
      expect(detailsSrc).toContain("fetchStatus === 'error'");
      expect(detailsSrc).toContain("fetchErrorKind === 'quota'");
    });
  });
});
