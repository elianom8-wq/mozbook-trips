/**
 * Short-lived, read-only server-side cache for the admin financial overview summary.
 *
 * Security & Consistency Guarantees:
 * - Callers MUST complete authentication and authorization (REPORTS_VIEW) BEFORE reading the cache.
 * - Never caches payment confirmation, webhook verification, or authoritative booking status endpoints.
 * - Automatically expires after TTL (default 60 seconds) and is explicitly invalidated on financial mutations.
 * - Coalesces concurrent in-flight computations so simultaneous admin dashboard opens trigger a single scan.
 */

export const DEFAULT_ADMIN_FINANCIAL_CACHE_TTL_MS = 60_000;

export interface CachedAdminFinancialPayload {
  summary: Record<string, any>;
  transactions: any[];
}

interface CacheEntry {
  payload: CachedAdminFinancialPayload;
  cachedAt: number;
  expiresAt: number;
}

let cachedEntry: CacheEntry | null = null;
let inFlightCompute: Promise<CachedAdminFinancialPayload> | null = null;
let cacheHits = 0;
let cacheMisses = 0;
let invalidationCount = 0;
let lastInvalidatedReason: string | null = null;

function clonePayload<T>(value: T): T {
  if (typeof structuredClone === 'function') {
    return structuredClone(value);
  }
  return JSON.parse(JSON.stringify(value));
}

export function getCachedAdminFinancialOverview(
  nowMs: number = Date.now()
): CachedAdminFinancialPayload | null {
  if (!cachedEntry) {
    return null;
  }
  if (nowMs >= cachedEntry.expiresAt) {
    cachedEntry = null;
    return null;
  }
  cacheHits += 1;
  return clonePayload(cachedEntry.payload);
}

export function setCachedAdminFinancialOverview(
  payload: CachedAdminFinancialPayload,
  ttlMs: number = DEFAULT_ADMIN_FINANCIAL_CACHE_TTL_MS,
  nowMs: number = Date.now()
): void {
  const safeTtlMs = Math.max(0, Number.isFinite(ttlMs) ? ttlMs : DEFAULT_ADMIN_FINANCIAL_CACHE_TTL_MS);
  if (safeTtlMs === 0) {
    cachedEntry = null;
    return;
  }
  cachedEntry = {
    payload: clonePayload(payload),
    cachedAt: nowMs,
    expiresAt: nowMs + safeTtlMs,
  };
}

export function invalidateAdminFinancialOverviewCache(reason: string = 'manual'): void {
  cachedEntry = null;
  inFlightCompute = null;
  invalidationCount += 1;
  lastInvalidatedReason = reason;
}

export async function getOrComputeAdminFinancialOverview(
  compute: () => Promise<CachedAdminFinancialPayload>,
  options?: {
    forceRefresh?: boolean;
    ttlMs?: number;
    nowMs?: number;
  }
): Promise<{ payload: CachedAdminFinancialPayload; fromCache: boolean; cachedAt: string | null }> {
  const forceRefresh = Boolean(options?.forceRefresh);
  const ttlMs = options?.ttlMs ?? DEFAULT_ADMIN_FINANCIAL_CACHE_TTL_MS;
  const nowMs = options?.nowMs ?? Date.now();

  if (!forceRefresh) {
    const hit = getCachedAdminFinancialOverview(nowMs);
    if (hit) {
      return {
        payload: hit,
        fromCache: true,
        cachedAt: cachedEntry ? new Date(cachedEntry.cachedAt).toISOString() : null,
      };
    }
  } else {
    cachedEntry = null;
  }

  cacheMisses += 1;

  if (!forceRefresh && inFlightCompute) {
    const shared = await inFlightCompute;
    return {
      payload: clonePayload(shared),
      fromCache: true,
      cachedAt: cachedEntry ? new Date(cachedEntry.cachedAt).toISOString() : null,
    };
  }

  const pending = compute();
  inFlightCompute = pending;
  try {
    const result = await pending;
    // Only cache authoritative results where data is marked available
    if (result?.summary?.reconciliation?.isDataAvailable !== false) {
      setCachedAdminFinancialOverview(result, ttlMs, options?.nowMs ?? Date.now());
    }
    return {
      payload: clonePayload(result),
      fromCache: false,
      cachedAt: cachedEntry ? new Date(cachedEntry.cachedAt).toISOString() : new Date(nowMs).toISOString(),
    };
  } finally {
    if (inFlightCompute === pending) {
      inFlightCompute = null;
    }
  }
}

export function getAdminFinancialOverviewCacheStats(nowMs: number = Date.now()) {
  const isFresh = Boolean(cachedEntry && nowMs < cachedEntry.expiresAt);
  return {
    isFresh,
    cachedAt: cachedEntry ? new Date(cachedEntry.cachedAt).toISOString() : null,
    expiresAt: cachedEntry ? new Date(cachedEntry.expiresAt).toISOString() : null,
    hits: cacheHits,
    misses: cacheMisses,
    invalidations: invalidationCount,
    lastInvalidatedReason,
    inFlight: Boolean(inFlightCompute),
  };
}

export function resetAdminFinancialOverviewCacheStatsForTests(): void {
  cachedEntry = null;
  inFlightCompute = null;
  cacheHits = 0;
  cacheMisses = 0;
  invalidationCount = 0;
  lastInvalidatedReason = null;
}
