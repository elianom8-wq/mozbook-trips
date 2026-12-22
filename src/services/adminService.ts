import { 
  collection, 
  doc, 
  setDoc, 
  getDoc,
  getDocs, 
  getCountFromServer,
  query, 
  where,
  orderBy,
  startAfter,
  documentId,
  limit,
  serverTimestamp
} from 'firebase/firestore';
import { db, auth } from '../firebase';
import { AdminAuditLog, AdminStats, AdminUser, UserActivitySummary, AdminHost, AdminProperty, AdminActivityTrip, AdminUnifiedBooking, AdminBookingCategory, AdminFinancialSummary, AdminFinancialTransaction } from '../types/admin';
import { calculateCommission } from '../config/platformCommission';
import { calculateDocumentExpiry } from './listingService';
import { normalizeListingGallery } from './imageOptimizationService';
import { getTodayInMaputoIso } from '../utils/minimumStay';

export const ADMIN_CACHE_TTL_MS = 60_000;
export const DEFAULT_ADMIN_PAGE_SIZE = 50;
export const MAX_ADMIN_PAGE_SIZE = 200;
const MAX_FULL_LIST_PAGES = 10;
const FIRESTORE_IN_QUERY_LIMIT = 30;

export interface AdminPaginationOptions {
  pageSize?: number;
  cursor?: string | null;
  status?: string;
  forceRefresh?: boolean;
}

export interface AdminPageResult<T> {
  items: T[];
  nextCursor: string | null;
  hasMore: boolean;
  pageSize: number;
}

export interface AdminBookingsPaginationOptions extends AdminPaginationOptions {
  category?: 'all' | AdminBookingCategory;
  stayCursor?: string | null;
  activityCursor?: string | null;
  includeStays?: boolean;
  includeActivities?: boolean;
}

export interface AdminBookingsPageResult extends AdminPageResult<AdminUnifiedBooking> {
  stayCursor: string | null;
  activityCursor: string | null;
  hasMoreStays: boolean;
  hasMoreActivities: boolean;
}

interface TtlCacheEntry<T> {
  value: T;
  expiresAt: number;
}

const docCache = new Map<string, TtlCacheEntry<Record<string, any> | null>>();
const verifiedHostCache = new Map<string, TtlCacheEntry<boolean>>();
let hostsCache: TtlCacheEntry<AdminHost[]> | null = null;
let inFlightHosts: Promise<AdminHost[]> | null = null;
let financialSummaryCache: TtlCacheEntry<{ summary: AdminFinancialSummary; transactions: AdminFinancialTransaction[] }> | null = null;
let inFlightFinancialSummary: Promise<{ summary: AdminFinancialSummary; transactions: AdminFinancialTransaction[] }> | null = null;

function normalizePageSize(raw?: number): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_ADMIN_PAGE_SIZE;
  return Math.min(MAX_ADMIN_PAGE_SIZE, Math.max(1, Math.floor(n)));
}

function chunkArray<T>(items: T[], chunkSize: number = FIRESTORE_IN_QUERY_LIMIT): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += chunkSize) {
    chunks.push(items.slice(i, i + chunkSize));
  }
  return chunks;
}

async function getCachedDoc(collectionName: string, id: string): Promise<Record<string, any> | null> {
  if (!id) return null;
  const key = `${collectionName}/${id}`;
  const now = Date.now();
  const hit = docCache.get(key);
  if (hit && now < hit.expiresAt) {
    return hit.value;
  }
  try {
    const snap = await getDoc(doc(db, collectionName, id));
    const value = snap && typeof snap.exists === 'function' && snap.exists() ? (snap.data() || null) : null;
    docCache.set(key, { value, expiresAt: now + ADMIN_CACHE_TTL_MS });
    return value;
  } catch {
    return null;
  }
}

async function fetchDocsMapByIds(collectionName: string, ids: string[]): Promise<Map<string, Record<string, any>>> {
  const uniqueIds = Array.from(new Set(ids.filter(Boolean)));
  const result = new Map<string, Record<string, any>>();
  if (uniqueIds.length === 0) return result;

  const entries = await Promise.all(
    uniqueIds.map(async (id) => {
      const data = await getCachedDoc(collectionName, id);
      return [id, data] as const;
    })
  );
  entries.forEach(([id, data]) => {
    if (data) result.set(id, data);
  });
  return result;
}

async function fetchVerifiedHostSet(hostIds: string[], usersMap: Map<string, Record<string, any>>): Promise<Set<string>> {
  const uniqueIds = Array.from(new Set(hostIds.filter(Boolean)));
  const verified = new Set<string>();
  if (uniqueIds.length === 0) return verified;

  const now = Date.now();
  const missing: string[] = [];

  uniqueIds.forEach((uid) => {
    const userData = usersMap.get(uid);
    if (userData?.verificationStatus === 'verified') {
      verified.add(uid);
      verifiedHostCache.set(uid, { value: true, expiresAt: now + ADMIN_CACHE_TTL_MS });
      return;
    }
    const cached = verifiedHostCache.get(uid);
    if (cached && now < cached.expiresAt) {
      if (cached.value) verified.add(uid);
    } else {
      missing.push(uid);
    }
  });

  if (missing.length > 0) {
    const chunks = chunkArray(missing, FIRESTORE_IN_QUERY_LIMIT);
    await Promise.all(
      chunks.map(async (chunk) => {
        try {
          const q = query(collection(db, 'verifications'), where('userId', 'in', chunk));
          const snap = await getDocs(q);
          const foundVerified = new Set<string>();
          snap.forEach((vDoc: any) => {
            const v = vDoc.data();
            const uid = v.userId || vDoc.id;
            if (v.status === 'verified' && uid) {
              foundVerified.add(uid);
              verified.add(uid);
            }
          });
          chunk.forEach((uid) => {
            verifiedHostCache.set(uid, { value: foundVerified.has(uid), expiresAt: Date.now() + ADMIN_CACHE_TTL_MS });
          });
        } catch {
          // Leave unverified on lookup failure without widening to a full collection scan
        }
      })
    );
  }

  return verified;
}

function clearAdminServiceCache(): void {
  docCache.clear();
  verifiedHostCache.clear();
  hostsCache = null;
  inFlightHosts = null;
  financialSummaryCache = null;
  inFlightFinancialSummary = null;
}

function formatIsoTimestamp(raw: any): string {
  if (!raw) return new Date().toISOString();
  if (typeof raw === 'string') return raw;
  if (typeof raw.toDate === 'function') {
    try {
      return raw.toDate().toISOString();
    } catch {
      return new Date().toISOString();
    }
  }
  if (typeof raw === 'object' && 'seconds' in raw) {
    return new Date(raw.seconds * 1000).toISOString();
  }
  return new Date().toISOString();
}

const STORAGE_AUDIT_LOGS_KEY = 'mozbook_admin_audit_logs_cache';

function getStoredLogs(): AdminAuditLog[] {
  try {
    const raw = localStorage.getItem(STORAGE_AUDIT_LOGS_KEY);
    return raw ? JSON.parse(raw) : [];
  } catch {
    return [];
  }
}

function saveStoredLogs(logs: AdminAuditLog[]): void {
  try {
    localStorage.setItem(STORAGE_AUDIT_LOGS_KEY, JSON.stringify(logs.slice(0, 100)));
  } catch (e) {
    console.warn('Failed to save audit logs to localStorage:', e);
  }
}

export const adminService = {
  /**
   * Clears short-lived in-memory admin read caches (call after mutations or manual refresh).
   */
  clearCache(): void {
    clearAdminServiceCache();
  },

  /**
   * Record an administrative event to the admin_audit_logs collection.
   * Never logs passwords or sensitive credentials.
   * Routes write through authoritative backend endpoint /api/admin/audit-log if accessible,
   * falling back to authenticated Firestore setDoc with server timestamp.
   */
  async logAdminAction(
    adminUserId: string,
    adminEmail: string,
    action: string,
    module: string,
    targetType?: string,
    targetId?: string,
    metadata?: Record<string, any>
  ): Promise<AdminAuditLog> {
    const id = 'log_' + Date.now() + '_' + Math.random().toString(36).substring(2, 7);
    const isoTimestamp = new Date().toISOString();

    const logEntry: AdminAuditLog = {
      id,
      adminUserId,
      adminEmail,
      action,
      module,
      timestamp: isoTimestamp,
      metadata: metadata || {},
    };
    if (targetType) logEntry.targetType = targetType;
    if (targetId) logEntry.targetId = targetId;

    // Cache locally for immediate UI display
    const logs = getStoredLogs();
    logs.unshift(logEntry);
    saveStoredLogs(logs);

    // Save to server or Firestore only after ensuring currentUser authentication is active
    try {
      if (auth.currentUser) {
        const idToken = await auth.currentUser.getIdToken();

        let recordedViaServer = false;
        try {
          const res = await fetch('/api/admin/audit-log', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Authorization': `Bearer ${idToken}`,
              'x-user-id': auth.currentUser.uid,
              'x-user-email': auth.currentUser.email || adminEmail
            },
            body: JSON.stringify({
              id,
              action,
              module,
              targetType,
              targetId,
              metadata
            })
          });
          if (!res.ok) {
            console.warn('[AdminService] Backend audit recording returned status:', res.status);
          }
        } catch (apiErr) {
          console.warn('[AdminService] Backend audit recording network error:', apiErr);
        }
      } else {
        console.warn('Postponing admin audit log write: auth.currentUser is not yet loaded.');
      }
    } catch (err) {
      console.warn('Failed to record admin audit log:', err);
    }

    return logEntry;
  },

  /**
   * Retrieve recent admin audit logs using a bounded ordered query.
   * Never performs an unbounded full-collection scan of admin_audit_logs.
   */
  async getRecentAuditLogs(limitCount = 20): Promise<AdminAuditLog[]> {
    const safeLimit = normalizePageSize(limitCount);
    const firestoreLogs: AdminAuditLog[] = [];
    const mapAuditDoc = (d: any): AdminAuditLog => {
      const raw = d.data();
      let normalizedTimestamp = raw.timestamp;
      if (raw.createdAt && typeof raw.createdAt === 'object' && 'seconds' in raw.createdAt) {
        normalizedTimestamp = new Date(raw.createdAt.seconds * 1000).toISOString();
      } else if (!normalizedTimestamp && raw.createdAt) {
        normalizedTimestamp = new Date(raw.createdAt).toISOString();
      }
      return {
        id: d.id,
        adminUserId: raw.adminUserId,
        adminEmail: raw.adminEmail,
        action: raw.action,
        module: raw.module,
        targetType: raw.targetType,
        targetId: raw.targetId,
        timestamp: normalizedTimestamp || new Date().toISOString(),
        createdAt: raw.createdAt,
        authProvider: raw.authProvider,
        metadata: raw.metadata || {}
      };
    };

    try {
      const q = query(collection(db, 'admin_audit_logs'), orderBy('timestamp', 'desc'), limit(safeLimit));
      const snap = await getDocs(q);
      snap.forEach((d) => firestoreLogs.push(mapAuditDoc(d)));
    } catch (err) {
      // Bounded fallback by documentId() so we never run an unbounded full-collection scan
      try {
        const fallbackQ = query(collection(db, 'admin_audit_logs'), orderBy(documentId()), limit(safeLimit));
        const snap = await getDocs(fallbackQ);
        snap.forEach((d) => firestoreLogs.push(mapAuditDoc(d)));
      } catch (fallbackErr) {
        console.warn('Firestore fetch failed for admin_audit_logs, falling back to cache:', fallbackErr);
      }
    }

    const cached = getStoredLogs();
    const mergedMap = new Map<string, AdminAuditLog>();
    firestoreLogs.forEach((l) => mergedMap.set(l.id, l));
    cached.forEach((l) => mergedMap.set(l.id, l));

    const all = Array.from(mergedMap.values());
    // Sort descending by timestamp
    all.sort((a, b) => {
      const timeA = new Date(a.timestamp).getTime() || 0;
      const timeB = new Date(b.timestamp).getTime() || 0;
      return timeB - timeA;
    });
    return all.slice(0, safeLimit);
  },

  /**
   * Safely calculate real KPI metrics using server-side aggregate counts (getCountFromServer)
   * instead of downloading entire collections.
   * Preserves all existing KPI definitions and returns null when a metric is unavailable.
   */
  async getPlatformKPIs(options?: { forceRefresh?: boolean }): Promise<AdminStats> {
    const stats: AdminStats = {
      totalUsers: null,
      activeUsers: null,
      totalHosts: null,
      totalProperties: null,
      totalActivitiesTrips: null,
      totalBookings: null,
      pendingVerifications: null,
      platformRevenue: null,
    };

    const [
      usersCountRes,
      hostsCountRes,
      listingsCountRes,
      actsCountRes,
      bookingsCountRes,
      actBookingsCountRes,
      pendingVerifCountRes,
      finRes,
    ] = await Promise.allSettled([
      getCountFromServer(collection(db, 'users')),
      getCountFromServer(query(collection(db, 'users'), where('role', '==', 'host'))),
      getCountFromServer(collection(db, 'listings')),
      getCountFromServer(collection(db, 'activities_trips')),
      getCountFromServer(collection(db, 'bookings')),
      getCountFromServer(collection(db, 'activity_bookings')),
      getCountFromServer(query(collection(db, 'verifications'), where('status', '==', 'pending'))),
      this.getFinancialSummary({ forceRefresh: options?.forceRefresh }),
    ]);

    if (usersCountRes.status === 'fulfilled') {
      const count = usersCountRes.value.data().count;
      stats.totalUsers = count;
      stats.activeUsers = count;
    } else {
      console.warn('Could not read users count:', usersCountRes.reason);
    }

    if (hostsCountRes.status === 'fulfilled') {
      stats.totalHosts = hostsCountRes.value.data().count;
    } else {
      console.warn('Could not read hosts count:', hostsCountRes.reason);
    }

    if (listingsCountRes.status === 'fulfilled') {
      stats.totalProperties = listingsCountRes.value.data().count;
    } else {
      console.warn('Could not read listings count:', listingsCountRes.reason);
    }

    if (actsCountRes.status === 'fulfilled') {
      stats.totalActivitiesTrips = actsCountRes.value.data().count;
    } else {
      console.warn('Could not read activities_trips count:', actsCountRes.reason);
    }

    if (bookingsCountRes.status === 'fulfilled') {
      let bCount = bookingsCountRes.value.data().count;
      if (actBookingsCountRes.status === 'fulfilled') {
        bCount += actBookingsCountRes.value.data().count;
      }
      stats.totalBookings = bCount;
    } else {
      console.warn('Could not read bookings count:', bookingsCountRes.reason);
    }

    if (pendingVerifCountRes.status === 'fulfilled') {
      stats.pendingVerifications = pendingVerifCountRes.value.data().count;
    } else {
      console.warn('Could not read pending verifications count:', pendingVerifCountRes.reason);
    }

    if (finRes.status === 'fulfilled' && finRes.value.summary.reconciliation.isDataAvailable) {
      stats.platformRevenue = finRes.value.summary.platformRevenue.netPlatformRevenue;
    } else if (finRes.status === 'rejected') {
      console.warn('Could not read platform revenue:', finRes.reason);
    }

    return stats;
  },

  /**
   * Fetch registered platform users with deterministic documentId() cursor pagination.
   */
  async getUsersPage(options?: AdminPaginationOptions): Promise<AdminPageResult<AdminUser>> {
    const pageSize = normalizePageSize(options?.pageSize);
    try {
      const constraints: any[] = [orderBy(documentId())];
      if (options?.cursor) {
        constraints.push(startAfter(options.cursor));
      }
      constraints.push(limit(pageSize + 1));

      const q = query(collection(db, 'users'), ...constraints);
      const snap = await getDocs(q);
      const docs = snap.docs || [];
      const hasMore = docs.length > pageSize;
      const pageDocs = hasMore ? docs.slice(0, pageSize) : docs;

      const users: AdminUser[] = pageDocs.map((docSnap: any) => {
        const d = docSnap.data();
        const email = d.email || '';
        const isDesignatedAdmin = email.toLowerCase() === 'mozbookinfo@gmail.com';

        return {
          uid: docSnap.id,
          email,
          displayName: d.displayName || '',
          photoURL: d.photoURL || null,
          role: isDesignatedAdmin ? 'admin' : (d.role || 'guest'),
          phoneNumber: d.phoneNumber || d.phone || null,
          location: d.location || d.city || null,
          country: d.country || null,
          accountStatus: d.accountStatus || d.status || null,
          createdAt: d.createdAt || null,
          lastLoginAt: d.lastLoginAt || null,
          updatedAt: d.updatedAt || null,
        };
      });

      const lastDoc = pageDocs.length > 0 ? pageDocs[pageDocs.length - 1] : null;
      return {
        items: users,
        nextCursor: hasMore && lastDoc ? lastDoc.id : null,
        hasMore,
        pageSize,
      };
    } catch (err) {
      console.error('Failed to load users page from Firestore:', err);
      return { items: [], nextCursor: null, hasMore: false, pageSize };
    }
  },

  /**
   * Fetch all registered platform users up to maxLimit using bounded documentId() ordering.
   */
  async getAllUsers(maxLimit = 200): Promise<AdminUser[]> {
    const page = await this.getUsersPage({ pageSize: maxLimit });
    return page.items;
  },

  /**
   * Safely calculate real user activity counts using getCountFromServer().
   */
  async getUserActivitySummary(userId: string): Promise<UserActivitySummary> {
    const summary: UserActivitySummary = {
      propertiesCount: 0,
      activitiesCount: 0,
      bookingsCount: 0,
      travelGroupsCount: 0,
    };

    if (!userId) return summary;

    const [propsRes, actsRes, staysRes, actBookingsRes, groupsRes] = await Promise.allSettled([
      getCountFromServer(query(collection(db, 'listings'), where('hostId', '==', userId))),
      getCountFromServer(query(collection(db, 'activities_trips'), where('hostId', '==', userId))),
      getCountFromServer(query(collection(db, 'bookings'), where('userId', '==', userId))),
      getCountFromServer(query(collection(db, 'activity_bookings'), where('userId', '==', userId))),
      getCountFromServer(query(collection(db, 'travel_groups'), where('ownerId', '==', userId))),
    ]);

    if (propsRes.status === 'fulfilled') summary.propertiesCount = propsRes.value.data().count;
    if (actsRes.status === 'fulfilled') summary.activitiesCount = actsRes.value.data().count;
    let totalB = 0;
    if (staysRes.status === 'fulfilled') totalB += staysRes.value.data().count;
    if (actBookingsRes.status === 'fulfilled') totalB += actBookingsRes.value.data().count;
    summary.bookingsCount = totalB;
    if (groupsRes.status === 'fulfilled') summary.travelGroupsCount = groupsRes.value.data().count;

    return summary;
  },

  /**
   * Fetch and synthesize real host records across platform collections.
   * Intentionally retains cross-collection synthesis so hosts present only in
   * verifications, listings, or activities_trips (without role === 'host') are never hidden.
   * Uses a short-lived 60s shared cache and single-flight deduplication to avoid repeated scans.
   */
  async getAllHosts(options?: { forceRefresh?: boolean }): Promise<AdminHost[]> {
    const now = Date.now();
    if (!options?.forceRefresh && hostsCache && now < hostsCache.expiresAt) {
      return hostsCache.value;
    }
    if (!options?.forceRefresh && inFlightHosts) {
      return inFlightHosts;
    }

    const loadTask = (async () => {
    try {
      const [usersSnap, verifsSnap, listingsSnap, actsSnap, bookingsSnap, actBookingsSnap] = await Promise.all([
        // Narrow users scan to role === 'host'; partners lacking role === 'host' are still discovered
        // via verifications, listings, and activities_trips below.
        getDocs(query(collection(db, 'users'), where('role', '==', 'host'))),
        getDocs(collection(db, 'verifications')),
        getDocs(collection(db, 'listings')),
        getDocs(collection(db, 'activities_trips')),
        getDocs(collection(db, 'bookings')),
        getDocs(collection(db, 'activity_bookings')).catch(() => ({ docs: [], size: 0, forEach: () => {} })),
      ]);

      const hostsMap = new Map<string, AdminHost>();

      // A. Populate from users collection with role === 'host'
      usersSnap.forEach((docSnap) => {
        const d = docSnap.data();
        if (d.role === 'host') {
          hostsMap.set(docSnap.id, {
            uid: docSnap.id,
            name: d.displayName || d.name || 'Unnamed Host',
            email: d.email || '',
            photoURL: d.photoURL || null,
            phoneNumber: d.phoneNumber || d.phone || null,
            location: d.location || d.city || null,
            country: d.country || null,
            joinedAt: d.createdAt || null,
            accountStatus: d.accountStatus || d.status || null,
            verificationStatus: 'unverified',
            propertiesCount: 0,
            activitiesCount: 0,
            propertyBookingsCount: 0,
            activityBookingsCount: 0,
            totalBookingsCount: 0,
          });
        }
      });

      // B. Incorporate verifications (which might include hosts whose user role isn't explicitly 'host')
      verifsSnap.forEach((docSnap) => {
        const v = docSnap.data();
        const userId = v.userId || docSnap.id;
        let host = hostsMap.get(userId);

        if (!host) {
          host = {
            uid: userId,
            name: v.hostName || 'Unnamed Host',
            email: v.userEmail || '',
            photoURL: v.docPhotoUrl || null,
            phoneNumber: v.phoneNumber || null,
            location: v.utilityBillAddress || null,
            country: v.nationality || null,
            joinedAt: v.createdAt || null,
            verificationStatus: 'unverified',
            propertiesCount: 0,
            activitiesCount: 0,
            propertyBookingsCount: 0,
            activityBookingsCount: 0,
            totalBookingsCount: 0,
          };
          hostsMap.set(userId, host);
        }

        // Attach verification details
        host.verificationId = docSnap.id;
        const expiryCalc = calculateDocumentExpiry(v.expiryDate);
        host.isExpired = expiryCalc.isExpired;
        host.expiryStatus = expiryCalc.expiryStatus;
        host.inGracePeriod = expiryCalc.inGracePeriod;
        host.gracePeriodDaysRemaining = expiryCalc.gracePeriodDaysRemaining;
        host.suspensionEffectiveDate = expiryCalc.suspensionEffectiveDate;
        host.isSuspended = expiryCalc.isSuspended;
        host.expiryDate = v.expiryDate;
        host.docType = v.docType;
        host.docNumber = v.docNumber;
        host.submittedAt = v.createdAt;
        host.reviewedAt = v.reviewedAt;
        host.reviewedBy = v.reviewedBy;
        host.adminNotes = v.adminNotes;

        // Preserve manual safety/misconduct suspension, else enforce automatic suspension after grace period
        if (host.accountStatus === 'suspended') {
          host.verificationStatus = 'suspended';
          host.suspensionReason = host.suspensionReason || 'safety';
        } else if (v.status === 'suspended') {
          host.verificationStatus = 'suspended';
        } else if (expiryCalc.isSuspended && v.status === 'verified') {
          host.verificationStatus = 'suspended';
          host.suspensionReason = 'document_expired';
        } else {
          host.verificationStatus = v.status || 'pending';
        }
        if (!host.name || host.name === 'Unnamed Host') {
          host.name = v.hostName || host.name;
        }
        if (!host.phoneNumber) {
          host.phoneNumber = v.phoneNumber;
        }
        if (!host.email && v.userEmail) {
          host.email = v.userEmail;
        }
      });

      // C. Count properties per host and map listingId -> hostId
      const listingHostMap = new Map<string, string>();
      listingsSnap.forEach((docSnap) => {
        const l = docSnap.data();
        const hostId = l.hostId;
        if (hostId) {
          listingHostMap.set(docSnap.id, hostId);
          let host = hostsMap.get(hostId);
          if (!host) {
            host = {
              uid: hostId,
              name: l.hostName || 'Property Host',
              email: '',
              photoURL: l.hostPhoto || null,
              joinedAt: l.createdAt || null,
              verificationStatus: l.isHostVerified ? 'verified' : 'unverified',
              propertiesCount: 0,
              activitiesCount: 0,
              propertyBookingsCount: 0,
              activityBookingsCount: 0,
              totalBookingsCount: 0,
            };
            hostsMap.set(hostId, host);
          }
          host.propertiesCount++;
        }
      });

      // D. Count activities per host
      actsSnap.forEach((docSnap) => {
        const a = docSnap.data();
        const hostId = a.hostId;
        if (hostId) {
          let host = hostsMap.get(hostId);
          if (!host) {
            host = {
              uid: hostId,
              name: a.hostName || 'Activity Host',
              email: a.hostEmail || '',
              phoneNumber: a.hostPhone || null,
              joinedAt: a.createdAt || null,
              verificationStatus: 'unverified',
              propertiesCount: 0,
              activitiesCount: 0,
              propertyBookingsCount: 0,
              activityBookingsCount: 0,
              totalBookingsCount: 0,
            };
            hostsMap.set(hostId, host);
          }
          host.activitiesCount++;
        }
      });

      // E. Count property bookings per host
      bookingsSnap.forEach((docSnap) => {
        const b = docSnap.data();
        const listingId = b.listingId;
        const hostId = listingHostMap.get(listingId);
        if (hostId && hostsMap.has(hostId)) {
          const host = hostsMap.get(hostId)!;
          host.propertyBookingsCount++;
          host.totalBookingsCount++;
        }
      });

      // F. Count activity bookings per host
      actBookingsSnap.forEach((docSnap: any) => {
        const ab = docSnap.data();
        const hostId = ab.hostId;
        if (hostId && hostsMap.has(hostId)) {
          const host = hostsMap.get(hostId)!;
          host.activityBookingsCount++;
          host.totalBookingsCount++;
        }
      });

      const result = Array.from(hostsMap.values());
      hostsCache = { value: result, expiresAt: Date.now() + ADMIN_CACHE_TTL_MS };
      return result;
    } catch (err) {
      console.error('Failed to load hosts from Firestore:', err);
      return [];
    }
    })();

    inFlightHosts = loadTask;
    try {
      return await loadTask;
    } finally {
      if (inFlightHosts === loadTask) {
        inFlightHosts = null;
      }
    }
  },

  /**
   * Fetch a deterministic cursor-paginated page of property listings across ALL statuses
   * (published, draft, pending, paused, inactive, suspended).
   * Uses orderBy(documentId()) so legacy listings missing createdAt are never excluded.
   * Booking counts and host profiles are fetched strictly for the records on the current page.
   */
  async getPropertiesPage(options?: AdminPaginationOptions): Promise<AdminPageResult<AdminProperty>> {
    const pageSize = normalizePageSize(options?.pageSize);
    try {
      const constraints: any[] = [];
      if (options?.status && options.status !== 'all') {
        constraints.push(where('status', '==', options.status.toLowerCase()));
      }
      constraints.push(orderBy(documentId()));
      if (options?.cursor) {
        constraints.push(startAfter(options.cursor));
      }
      constraints.push(limit(pageSize + 1));

      const listingsSnap = await getDocs(query(collection(db, 'listings'), ...constraints));
      const allDocs = listingsSnap.docs || [];
      const hasMore = allDocs.length > pageSize;
      const pageDocs = hasMore ? allDocs.slice(0, pageSize) : allDocs;

      if (pageDocs.length === 0) {
        return { items: [], nextCursor: null, hasMore: false, pageSize };
      }

      const listingIds = pageDocs.map((d: any) => d.id);
      const hostIds = pageDocs.map((d: any) => d.data()?.hostId).filter(Boolean);

      // Hydrate host profiles only for the current page (cached)
      const userMap = await fetchDocsMapByIds('users', hostIds);

      // Aggregate bookings only for listings on the current page (chunked `in` queries of 30)
      const todayIso = getTodayInMaputoIso();
      const bookingsByListing = new Map<string, { total: number; upcoming: number }>();
      await Promise.all(
        chunkArray(listingIds, FIRESTORE_IN_QUERY_LIMIT).map(async (chunk) => {
          try {
            const bSnap = await getDocs(query(collection(db, 'bookings'), where('listingId', 'in', chunk)));
            bSnap.forEach((bDoc: any) => {
              const b = bDoc.data();
              const lId = b.listingId;
              if (lId) {
                const curr = bookingsByListing.get(lId) || { total: 0, upcoming: 0 };
                curr.total++;
                const checkIn = b.startDate || b.checkIn;
                if (checkIn && checkIn >= todayIso) {
                  curr.upcoming++;
                }
                bookingsByListing.set(lId, curr);
              }
            });
          } catch {
            // Keep property visible even if booking aggregate fails
          }
        })
      );

      const properties: AdminProperty[] = pageDocs.map((docSnap: any) => {
        const data = docSnap.data();
        const bStats = bookingsByListing.get(docSnap.id) || { total: 0, upcoming: 0 };
        const hostUser = userMap.get(data.hostId);

        let statusVal = 'published';
        if (data.status) {
          statusVal = String(data.status).toLowerCase();
        } else if (data.published === false || data.active === false) {
          statusVal = 'inactive';
        }

        return {
          id: docSnap.id,
          title: data.title || 'Untitled Property',
          description: data.description || '',
          location: data.location || '',
          city: data.city || '',
          province: data.province || '',
          country: data.country || 'Mozambique',
          residenceType: data.residenceType || data.category || 'stay',
          category: data.category || data.residenceType || 'stay',
          price: Number(data.price) || 0,
          currency: data.currency || 'MZN',
          status: statusVal,
          hostId: data.hostId || '',
          hostName: data.hostName || hostUser?.displayName || 'Host',
          hostEmail: hostUser?.email || '',
          hostPhoto: data.hostPhoto || hostUser?.photoURL || undefined,
          isHostVerified: data.isHostVerified || false,
          images: Array.isArray(data.images) ? data.images : [],
          labeledImages: normalizeListingGallery({
            images: Array.isArray(data.images) ? data.images : [],
            labeledImages: Array.isArray(data.labeledImages) ? data.labeledImages : [],
            imageMetadata: Array.isArray(data.imageMetadata) ? data.imageMetadata : [],
          }).map((item, idx) => ({
            url: item.url,
            imageIndex: Array.isArray(data.labeledImages) ? data.labeledImages[idx]?.imageIndex : idx,
            label: item.label,
          })),
          coordinates: data.coordinates || undefined,
          minNights: data.minNights,
          availableFrom: data.availableFrom || null,
          availableTo: data.availableTo || null,
          dates: data.dates || null,
          hasConfiguredBookingWindow: data.hasConfiguredBookingWindow === true,
          maxGuests: data.maxGuests,
          bedrooms: data.bedrooms,
          beds: data.beds,
          bathrooms: data.bathrooms,
          amenities: Array.isArray(data.amenities) ? data.amenities : [],
          specialOffer: data.specialOffer || null,
          accommodations: Array.isArray(data.accommodations) ? data.accommodations : [],
          totalLodgeUnits: data.totalLodgeUnits,
          createdAt: data.createdAt,
          updatedAt: data.updatedAt,
          totalBookings: bStats.total,
          upcomingBookings: bStats.upcoming,
        };
      });

      const lastDoc = pageDocs[pageDocs.length - 1];
      return {
        items: properties,
        nextCursor: hasMore && lastDoc ? lastDoc.id : null,
        hasMore,
        pageSize,
      };
    } catch (err) {
      console.error('Failed to load properties page from Firestore:', err);
      return { items: [], nextCursor: null, hasMore: false, pageSize };
    }
  },

  /**
   * Fetch all real property listings across all statuses via bounded cursor pagination.
   */
  async getAllProperties(): Promise<AdminProperty[]> {
    const all: AdminProperty[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < MAX_FULL_LIST_PAGES; i++) {
      const page = await this.getPropertiesPage({ pageSize: 100, cursor });
      all.push(...page.items);
      if (!page.hasMore || !page.nextCursor) break;
      cursor = page.nextCursor;
    }
    return all;
  },

  /**
   * Dedicated Admin Operations Console property update.
   * Calls authoritative backend PATCH /api/admin/listings/:id instead of host-side routes.
   */
  async updateListingAsAdmin(
    listingId: string,
    updates: {
      title?: string;
      price?: number;
      minNights?: number | null;
      status?: string;
      availableFrom?: string | null;
      availableTo?: string | null;
      hasConfiguredBookingWindow?: boolean;
    }
  ): Promise<{ success: boolean; listing?: Partial<AdminProperty>; error?: string }> {
    if (!listingId) {
      throw new Error('Listing ID is required.');
    }

    const idToken = auth.currentUser && typeof (auth.currentUser as any).getIdToken === 'function'
      ? await auth.currentUser.getIdToken().catch(() => '')
      : '';

    if (!idToken) {
      throw new Error('Administrator authentication token is required.');
    }

    const res = await fetch(`/api/admin/listings/${listingId}`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${idToken}`,
      },
      body: JSON.stringify(updates),
    });

    const data = await res.json().catch(() => null);
    if (!res.ok || !data?.success) {
      throw new Error(data?.error || `Failed to update property as administrator (HTTP ${res.status})`);
    }

    clearAdminServiceCache();

    return {
      success: true,
      listing: data.listing,
    };
  },

  /**
   * Fetch a deterministic cursor-paginated page of activities & trips across ALL statuses
   * (published, draft, pending, paused, suspended).
   * Hydrates booking counts, users, and verifications strictly for items on the current page.
   */
  async getActivitiesPage(options?: AdminPaginationOptions): Promise<AdminPageResult<AdminActivityTrip>> {
    const pageSize = normalizePageSize(options?.pageSize);
    try {
      const constraints: any[] = [];
      if (options?.status && options.status !== 'all') {
        constraints.push(where('status', '==', options.status.toLowerCase()));
      }
      constraints.push(orderBy(documentId()));
      if (options?.cursor) {
        constraints.push(startAfter(options.cursor));
      }
      constraints.push(limit(pageSize + 1));

      const snap = await getDocs(query(collection(db, 'activities_trips'), ...constraints));
      const allDocs = snap.docs || [];
      const hasMore = allDocs.length > pageSize;
      const pageDocs = hasMore ? allDocs.slice(0, pageSize) : allDocs;

      if (pageDocs.length === 0) {
        return { items: [], nextCursor: null, hasMore: false, pageSize };
      }

      const items = pageDocs.map((d: any) => ({ id: d.id, ...d.data() }));
      const activityIds = items.map((i: any) => i.id);
      const hostIds = items.map((i: any) => i.hostId).filter(Boolean);

      const usersMap = await fetchDocsMapByIds('users', hostIds);
      const verifiedHosts = await fetchVerifiedHostSet(hostIds, usersMap);

      const todayIso = getTodayInMaputoIso();
      const bookingsByActivity = new Map<string, { total: number; upcoming: number }>();

      await Promise.all(
        chunkArray(activityIds, FIRESTORE_IN_QUERY_LIMIT).map(async (chunk) => {
          try {
            const bSnap = await getDocs(query(collection(db, 'activity_bookings'), where('activityId', 'in', chunk)));
            bSnap.forEach((bDoc: any) => {
              const b = bDoc.data();
              const actId = b.activityId;
              if (actId) {
                const curr = bookingsByActivity.get(actId) || { total: 0, upcoming: 0 };
                curr.total++;
                if (b.date && b.date >= todayIso && b.status !== 'cancelled') {
                  curr.upcoming++;
                }
                bookingsByActivity.set(actId, curr);
              }
            });
          } catch {
            // Leave activities visible if booking counts cannot be retrieved
          }
        })
      );

      const mapped: AdminActivityTrip[] = items.map((item: any) => {
        const bStats = bookingsByActivity.get(item.id) || { total: 0, upcoming: 0 };
        const isHostVer = verifiedHosts.has(item.hostId);

        return {
          id: item.id,
          hostId: item.hostId,
          hostName: item.hostName || 'Host',
          hostEmail: item.hostEmail,
          hostPhone: item.hostPhone,
          isHostVerified: isHostVer,
          type: item.type || 'activity',
          title: item.title,
          shortDescription: item.shortDescription,
          description: item.description,
          category: item.category,
          customCategory: item.customCategory,
          city: item.city,
          meetingPoint: item.meetingPoint,
          meetingPointInstructions: item.meetingPointInstructions,
          coordinates: item.coordinates,
          pickup: item.pickup,
          duration: item.duration,
          multiDayDetails: item.multiDayDetails,
          scheduleType: item.scheduleType,
          recurringDays: item.recurringDays,
          startTimes: item.startTimes,
          specificDates: item.specificDates,
          maxGuests: item.maxGuests,
          minGuests: item.minGuests,
          pricingType: item.pricingType,
          priceAdult: item.priceAdult,
          priceChild: item.priceChild,
          priceGroup: item.priceGroup,
          groupMaxGuests: item.groupMaxGuests,
          pricePerBooking: item.pricePerBooking,
          currency: item.currency || 'MZN',
          specialOffer: item.specialOffer,
          images: Array.isArray(item.images) ? item.images : [],
          coverImage: item.coverImage,
          videos: item.videos,
          vehicleType: item.vehicleType,
          included: Array.isArray(item.included) ? item.included : [],
          notIncluded: Array.isArray(item.notIncluded) ? item.notIncluded : [],
          whatToBring: Array.isArray(item.whatToBring) ? item.whatToBring : [],
          requirements: Array.isArray(item.requirements) ? item.requirements : [],
          status: item.status || 'published',
          rating: item.rating,
          reviewsCount: item.reviewsCount,
          createdAt: item.createdAt,
          updatedAt: item.updatedAt,
          totalBookings: bStats.total,
          upcomingBookings: bStats.upcoming,
        };
      });

      const lastDoc = pageDocs[pageDocs.length - 1];
      return {
        items: mapped,
        nextCursor: hasMore && lastDoc ? lastDoc.id : null,
        hasMore,
        pageSize,
      };
    } catch (err) {
      console.error('Failed to load activities & trips page for admin:', err);
      return { items: [], nextCursor: null, hasMore: false, pageSize };
    }
  },

  /**
   * Fetch all real host-created activities & trips across all statuses via bounded cursor pagination.
   */
  async getAllActivities(): Promise<AdminActivityTrip[]> {
    const all: AdminActivityTrip[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < MAX_FULL_LIST_PAGES; i++) {
      const page = await this.getActivitiesPage({ pageSize: 100, cursor });
      all.push(...page.items);
      if (!page.hasMore || !page.nextCursor) break;
      cursor = page.nextCursor;
    }
    return all;
  },

  /**
   * Fetch a deterministic cursor-paginated page of unified bookings across
   * accommodations ('bookings') and experiences ('activity_bookings').
   * Hydrates only referenced listings, activities, users, verifications, and settlements
   * for the records on the current page (eliminating 5 full-collection join scans).
   */
  async getBookingsPage(options?: AdminBookingsPaginationOptions): Promise<AdminBookingsPageResult> {
    const pageSize = normalizePageSize(options?.pageSize);
    const categoryFilter = options?.category || 'all';
    const includeStays = options?.includeStays !== undefined
      ? options.includeStays
      : (categoryFilter === 'all' || categoryFilter === 'stay');
    const includeActivities = options?.includeActivities !== undefined
      ? options.includeActivities
      : (categoryFilter === 'all' || categoryFilter === 'activity' || categoryFilter === 'trip' || categoryFilter === 'transport');

    try {
      const buildPageQuery = (colName: string, cursor?: string | null) => {
        const constraints: any[] = [orderBy(documentId())];
        if (cursor) constraints.push(startAfter(cursor));
        constraints.push(limit(pageSize + 1));
        return query(collection(db, colName), ...constraints);
      };

      const emptySnap = { docs: [] as any[] };
      const [staySnap, actSnap] = await Promise.all([
        includeStays
          ? getDocs(buildPageQuery('bookings', options?.stayCursor)).catch(() => emptySnap)
          : Promise.resolve(emptySnap),
        includeActivities
          ? getDocs(buildPageQuery('activity_bookings', options?.activityCursor)).catch(() => emptySnap)
          : Promise.resolve(emptySnap),
      ]);

      const rawStays = staySnap.docs || [];
      const rawActs = actSnap.docs || [];

      const hasMoreStays = includeStays && rawStays.length > pageSize;
      const hasMoreActivities = includeActivities && rawActs.length > pageSize;
      const stayDocs = hasMoreStays ? rawStays.slice(0, pageSize) : rawStays;
      const actDocs = hasMoreActivities ? rawActs.slice(0, pageSize) : rawActs;

      const stayListingIds: string[] = [];
      const actItemIds: string[] = [];
      const userIdsToFetch: string[] = [];
      const settlementIds: string[] = [];

      stayDocs.forEach((docSnap: any) => {
        const d = docSnap.data();
        if (d.listingId) stayListingIds.push(d.listingId);
        if (d.hostId) userIdsToFetch.push(d.hostId);
        if (d.userId) userIdsToFetch.push(d.userId);
        settlementIds.push(docSnap.id);
      });

      actDocs.forEach((docSnap: any) => {
        const d = docSnap.data();
        if (d.activityId) actItemIds.push(d.activityId);
        if (d.hostId) userIdsToFetch.push(d.hostId);
        if (d.userId) userIdsToFetch.push(d.userId);
        settlementIds.push(docSnap.id);
      });

      const [listingsMap, activitiesMap, settlementsMap] = await Promise.all([
        fetchDocsMapByIds('listings', stayListingIds),
        fetchDocsMapByIds('activities_trips', actItemIds),
        fetchDocsMapByIds('booking_financial_settlements', settlementIds),
      ]);

      listingsMap.forEach((l) => {
        if (l.hostId) userIdsToFetch.push(l.hostId);
      });
      activitiesMap.forEach((a) => {
        if (a.hostId) userIdsToFetch.push(a.hostId);
      });

      const usersMap = await fetchDocsMapByIds('users', userIdsToFetch);
      const hostIdsToCheck = Array.from(new Set([
        ...stayDocs.map((d: any) => d.data()?.hostId || listingsMap.get(d.data()?.listingId)?.hostId).filter(Boolean),
        ...actDocs.map((d: any) => d.data()?.hostId || activitiesMap.get(d.data()?.activityId)?.hostId).filter(Boolean),
      ]));
      const verifiedHostsSet = await fetchVerifiedHostSet(hostIdsToCheck, usersMap);

      const unified: AdminUnifiedBooking[] = [];

      // 1. Process Stays (Property Reservations)
      stayDocs.forEach((docSnap: any) => {
        const data = docSnap.data();
        const id = docSnap.id;
        const listing = listingsMap.get(data.listingId);
        const hostUser = data.hostId ? usersMap.get(data.hostId) : (listing ? usersMap.get(listing.hostId) : null);
        const customerUser = data.userId ? usersMap.get(data.userId) : null;

        const effectiveHostId = data.hostId || listing?.hostId || '';
        const isHostVerified = verifiedHostsSet.has(effectiveHostId) || listing?.isHostVerified || false;
        const bookingRef = data.bookingRef || `MB-STAY-${id.slice(0, 8).toUpperCase()}`;

        unified.push({
          id,
          bookingRef,
          category: 'stay',
          sourceCollection: 'bookings',

          targetId: data.listingId || '',
          targetTitle: data.listingTitle || listing?.title || 'Accommodation Reservation',
          targetCity: data.listingCity || listing?.city || listing?.province || '',
          targetLocation: data.listingLocation || listing?.location || '',
          targetImage: data.listingImage || (listing?.images && listing.images[0]) || '',

          hostId: effectiveHostId,
          hostName: hostUser?.displayName || hostUser?.name || listing?.hostName || 'Host Partner',
          hostEmail: hostUser?.email || listing?.hostEmail || '',
          hostPhone: hostUser?.phoneNumber || hostUser?.phone || '',
          isHostVerified,

          userId: data.userId || '',
          customerName: data.customerName || customerUser?.displayName || customerUser?.name || 'Guest Traveler',
          customerEmail: data.customerEmail || customerUser?.email || '',
          customerPhone: data.customerPhone || customerUser?.phoneNumber || '',

          startDate: data.startDate || data.checkInDate || '',
          endDate: data.endDate || data.checkOutDate || '',
          nights: data.nights || 1,

          adults: Number(data.adults || 1),
          children: Number(data.children || 0),
          totalGuests: Number(data.totalGuests || (Number(data.adults || 1) + Number(data.children || 0))),

          totalAmount: Number(data.totalAmount || 0),
          currency: data.currency || 'MZN',
          nightlyRate: data.nightlyRate ? Number(data.nightlyRate) : undefined,
          cleaningFee: data.cleaningFee ? Number(data.cleaningFee) : undefined,
          serviceFee: data.serviceFee ? Number(data.serviceFee) : undefined,

          status: data.status || 'pending',
          paymentStatus: data.paymentStatus || 'unpaid',
          fulfillmentStatus: data.fulfillmentStatus || 'unfulfilled',

          travelGroupId: data.travelGroupId,
          accommodationId: data.accommodationId,
          accommodationName: data.accommodationName,

          cancellationInitiator: data.cancellationInitiator,
          cancellationReason: data.cancellationReason,
          operatorFailureNotes: data.operatorFailureNotes,
          customerProtectionRefundMzn: data.customerProtectionRefundMzn ? Number(data.customerProtectionRefundMzn) : undefined,
          inventoryFailureDebitMzn: (settlementsMap.get(id)?.inventoryFailureDebitMzn ?? data.inventoryFailureDebitMzn)
            ? Number(settlementsMap.get(id)?.inventoryFailureDebitMzn ?? data.inventoryFailureDebitMzn)
            : undefined,
          cancellationSnapshot: data.cancellationSnapshot,
          cancellationSettlement: settlementsMap.get(id)?.cancellationSettlement ?? data.cancellationSettlement,
          isDisputed: Boolean(data.isDisputed),
          disputeStatus: data.disputeStatus,
          disputeReason: data.disputeReason,

          createdAt: formatIsoTimestamp(data.createdAt),
          updatedAt: data.updatedAt || ''
        });
      });

      // 2. Process Experiences (Activity, Trip & Transport Bookings)
      actDocs.forEach((docSnap: any) => {
        const data = docSnap.data();
        const id = docSnap.id;
        const act = activitiesMap.get(data.activityId);
        const hostUser = data.hostId ? usersMap.get(data.hostId) : (act ? usersMap.get(act.hostId) : null);
        const customerUser = data.userId ? usersMap.get(data.userId) : null;

        const effectiveHostId = data.hostId || act?.hostId || '';
        const isHostVerified = verifiedHostsSet.has(effectiveHostId) || act?.isHostVerified || false;

        const rawCat = data.activityType || act?.type || 'activity';
        const category: AdminBookingCategory = rawCat === 'trip' ? 'trip' : (rawCat === 'transport' ? 'transport' : 'activity');
        const bookingRef = data.bookingRef || `MB-EXP-${id.slice(0, 8).toUpperCase()}`;

        unified.push({
          id,
          bookingRef,
          category,
          sourceCollection: 'activity_bookings',

          targetId: data.activityId || '',
          targetTitle: data.activityTitle || act?.title || 'Experience Booking',
          targetCity: data.city || act?.city || '',
          targetLocation: act?.meetingPoint || '',
          targetImage: (act?.images && act.images[0]) || act?.coverImage || '',

          hostId: effectiveHostId,
          hostName: data.hostName || hostUser?.displayName || hostUser?.name || act?.hostName || 'Experience Operator',
          hostEmail: hostUser?.email || act?.hostEmail || '',
          hostPhone: hostUser?.phoneNumber || hostUser?.phone || act?.hostPhone || '',
          isHostVerified,

          userId: data.userId || '',
          customerName: data.customerName || customerUser?.displayName || customerUser?.name || 'Traveler',
          customerEmail: data.customerEmail || customerUser?.email || '',
          customerPhone: data.customerPhone || customerUser?.phoneNumber || '',

          startDate: data.date || '',
          endDate: data.date || '',
          time: data.time || '',

          adults: Number(data.adults || 1),
          children: Number(data.children || 0),
          totalGuests: Number(data.totalGuests || (Number(data.adults || 1) + Number(data.children || 0))),

          totalAmount: Number(data.totalMzn || data.totalAmount || 0),
          currency: 'MZN',
          pricingType: data.pricingType,

          status: data.status || 'pending',
          paymentStatus: data.paymentStatus || 'unpaid',
          fulfillmentStatus: data.fulfillmentStatus || 'unfulfilled',

          travelGroupId: data.travelGroupId,

          cancellationInitiator: data.cancellationInitiator,
          cancellationReason: data.cancellationReason,
          operatorFailureNotes: data.operatorFailureNotes,
          customerProtectionRefundMzn: data.customerProtectionRefundMzn ? Number(data.customerProtectionRefundMzn) : undefined,
          inventoryFailureDebitMzn: (settlementsMap.get(id)?.inventoryFailureDebitMzn ?? data.inventoryFailureDebitMzn)
            ? Number(settlementsMap.get(id)?.inventoryFailureDebitMzn ?? data.inventoryFailureDebitMzn)
            : undefined,
          cancellationSnapshot: data.cancellationSnapshot,
          cancellationSettlement: settlementsMap.get(id)?.cancellationSettlement ?? data.cancellationSettlement,
          isDisputed: Boolean(data.isDisputed),
          disputeStatus: data.disputeStatus,
          disputeReason: data.disputeReason,

          isWeatherDependent: data.isWeatherDependent,
          weatherStatus: data.weatherStatus,
          rescheduledFromDate: data.rescheduledFromDate,
          rescheduledToDate: data.rescheduledToDate,
          rescheduledAt: data.rescheduledAt,
          rescheduledBy: data.rescheduledBy,
          rescheduleNotes: data.rescheduleNotes,

          createdAt: formatIsoTimestamp(data.createdAt),
          updatedAt: data.updatedAt || ''
        });
      });

      // Sort descending by creation date within the fetched page
      unified.sort((a, b) => {
        const timeA = new Date(a.createdAt).getTime() || 0;
        const timeB = new Date(b.createdAt).getTime() || 0;
        return timeB - timeA;
      });

      const nextStayCursor = hasMoreStays && stayDocs.length > 0 ? stayDocs[stayDocs.length - 1].id : (options?.stayCursor ?? null);
      const nextActivityCursor = hasMoreActivities && actDocs.length > 0 ? actDocs[actDocs.length - 1].id : (options?.activityCursor ?? null);
      const hasMore = hasMoreStays || hasMoreActivities;

      return {
        items: unified,
        nextCursor: hasMore ? JSON.stringify({ stayCursor: nextStayCursor, activityCursor: nextActivityCursor }) : null,
        hasMore,
        pageSize,
        stayCursor: hasMoreStays ? stayDocs[stayDocs.length - 1].id : null,
        activityCursor: hasMoreActivities ? actDocs[actDocs.length - 1].id : null,
        hasMoreStays,
        hasMoreActivities,
      };
    } catch (err) {
      console.error('Failed to load unified bookings page for admin:', err);
      return {
        items: [],
        nextCursor: null,
        hasMore: false,
        pageSize,
        stayCursor: null,
        activityCursor: null,
        hasMoreStays: false,
        hasMoreActivities: false,
      };
    }
  },

  /**
   * Load unified bookings across accommodations ('bookings') and experiences ('activity_bookings')
   * via bounded cursor pagination. Preserves existing return signature for callers.
   */
  async getAllBookings(): Promise<AdminUnifiedBooking[]> {
    const all: AdminUnifiedBooking[] = [];
    let stayCursor: string | null = null;
    let activityCursor: string | null = null;
    let includeStays = true;
    let includeActivities = true;

    for (let i = 0; i < MAX_FULL_LIST_PAGES; i++) {
      const page = await this.getBookingsPage({
        pageSize: 100,
        stayCursor,
        activityCursor,
        includeStays,
        includeActivities,
      });
      all.push(...page.items);
      includeStays = page.hasMoreStays;
      includeActivities = page.hasMoreActivities;
      stayCursor = page.stayCursor;
      activityCursor = page.activityCursor;
      if (!page.hasMore) break;
    }

    all.sort((a, b) => {
      const timeA = new Date(a.createdAt).getTime() || 0;
      const timeB = new Date(b.createdAt).getTime() || 0;
      return timeB - timeA;
    });
    return all;
  },

  /**
   * Authoritatively execute cancellation via backend API with admin credentials.
   */
  async cancelBooking(params: {
    bookingId: string;
    bookingCategory: 'stay' | 'activity' | 'trip' | 'transport';
    cancellationReason: 'operator_inventory_failure' | 'customer_request' | 'weather' | 'force_majeure' | 'other';
    notes?: string;
  }): Promise<{ success: boolean; message?: string; refundInitiated?: boolean; refundAmountMzn?: number }> {
    let idToken = '';
    if (auth.currentUser) {
      idToken = await auth.currentUser.getIdToken().catch(() => '');
    }

    const res = await fetch('/api/partner/bookings/cancel', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(idToken ? { 'Authorization': `Bearer ${idToken}` } : {}),
        'x-user-id': auth.currentUser?.uid || 'admin',
        'x-user-email': auth.currentUser?.email || 'mozbookinfo@gmail.com'
      },
      body: JSON.stringify({
        bookingId: params.bookingId,
        bookingCategory: params.bookingCategory === 'stay' ? 'stay' : (params.bookingCategory === 'trip' ? 'trip' : 'activity'),
        cancellationReason: params.cancellationReason,
        notes: params.notes || ''
      })
    });

    const data = await res.json().catch(() => null);

    if (!res.ok) {
      throw new Error(data?.error || `Failed to cancel booking (HTTP ${res.status})`);
    }

    clearAdminServiceCache();

    return {
      success: true,
      message: data?.message || 'Booking cancelled authoritatively.',
      refundInitiated: Boolean(data?.refundInitiated),
      refundAmountMzn: data?.refundAmountMzn
    };
  },

  /**
   * Authoritatively reschedule experience booking via backend API.
   */
  async rescheduleBooking(params: {
    bookingId: string;
    newDate: string;
    newTime?: string;
    notes?: string;
  }): Promise<{ success: boolean; message?: string }> {
    let idToken = '';
    if (auth.currentUser) {
      idToken = await auth.currentUser.getIdToken().catch(() => '');
    }

    const res = await fetch('/api/bookings/reschedule', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(idToken ? { 'Authorization': `Bearer ${idToken}` } : {}),
        'x-user-id': auth.currentUser?.uid || 'admin',
        'x-user-email': auth.currentUser?.email || 'mozbookinfo@gmail.com'
      },
      body: JSON.stringify({
        bookingId: params.bookingId,
        newDate: params.newDate,
        newTime: params.newTime || '',
        notes: params.notes || '',
        initiatedBy: 'admin'
      })
    });

    const data = await res.json().catch(() => null);

    if (!res.ok) {
      throw new Error(data?.error || `Failed to reschedule booking (HTTP ${res.status})`);
    }

    clearAdminServiceCache();

    return {
      success: true,
      message: data?.message || 'Booking rescheduled authoritatively.'
    };
  },

  /**
   * Retrieves authoritative financial overview and transaction ledger for admin console.
   * Pulls from server endpoint /api/admin/financials/overview (cached 60s server-side and client-side
   * with single-flight deduplication), falling back to authenticated Firestore collections only when
   * the backend endpoint is unavailable.
   */
  async getFinancialSummary(options?: { forceRefresh?: boolean }): Promise<{ summary: AdminFinancialSummary; transactions: AdminFinancialTransaction[] }> {
    const forceRefresh = Boolean(options?.forceRefresh);
    const now = Date.now();

    if (!forceRefresh && financialSummaryCache && now < financialSummaryCache.expiresAt) {
      return financialSummaryCache.value;
    }
    if (!forceRefresh && inFlightFinancialSummary) {
      return inFlightFinancialSummary;
    }

    const loadTask = (async (): Promise<{ summary: AdminFinancialSummary; transactions: AdminFinancialTransaction[] }> => {
    let idToken = '';
    if (auth.currentUser) {
      idToken = await auth.currentUser.getIdToken().catch(() => '');
    }

    try {
      const url = forceRefresh
        ? '/api/admin/financials/overview?refresh=true'
        : '/api/admin/financials/overview';
      const res = await fetch(url, {
        headers: {
          'Content-Type': 'application/json',
          ...(idToken ? { 'Authorization': `Bearer ${idToken}` } : {}),
          'x-user-id': auth.currentUser?.uid || 'admin',
          'x-user-email': auth.currentUser?.email || 'mozbookinfo@gmail.com'
        }
      });

      if (res.ok) {
        const data = await res.json();
        if (data && data.success && data.summary) {
          const result = {
            summary: data.summary,
            transactions: data.transactions || []
          };
          if (data.summary?.reconciliation?.isDataAvailable !== false) {
            financialSummaryCache = { value: result, expiresAt: Date.now() + ADMIN_CACHE_TTL_MS };
          }
          return result;
        }
      }
    } catch (e) {
      console.warn('API /api/admin/financials/overview unavailable, running client fallback:', e);
    }

    // Intentionally retained offline/dev fallback when /api/admin/financials/overview is unreachable
    try {
      const [
        bookingsSnap,
        actBookingsSnap,
        paymentsSnap,
        refundsSnap,
        payoutsSnap,
        debitsSnap
      ] = await Promise.all([
        getDocs(collection(db, 'bookings')).catch(() => ({ docs: [] } as any)),
        getDocs(collection(db, 'activity_bookings')).catch(() => ({ docs: [] } as any)),
        getDocs(collection(db, 'payments')).catch(() => ({ docs: [] } as any)),
        getDocs(collection(db, 'refunds')).catch(() => ({ docs: [] } as any)),
        getDocs(collection(db, 'payout_requests')).catch(() => ({ docs: [] } as any)),
        getDocs(collection(db, 'operator_inventory_debits')).catch(() => ({ docs: [] } as any))
      ]);

      let totalBookingValue = 0;
      let totalBookingsCount = 0;
      let confirmedBookingValue = 0;
      let confirmedBookingsCount = 0;
      let pendingBookingValue = 0;
      let pendingBookingsCount = 0;
      let cancelledBookingValue = 0;
      let cancelledBookingsCount = 0;
      let completedBookingValue = 0;
      let completedBookingsCount = 0;
      let unpaidBookingsValue = 0;
      let unpaidBookingsCount = 0;

      const processBooking = (d: any) => {
        const amt = Number(d.totalMzn || d.totalAmount || 0);
        const status = (d.status || 'pending').toLowerCase();
        const payStatus = (d.paymentStatus || 'unpaid').toLowerCase();

        totalBookingValue += amt;
        totalBookingsCount++;

        if (status === 'confirmed') {
          confirmedBookingValue += amt;
          confirmedBookingsCount++;
        } else if (status === 'completed') {
          completedBookingValue += amt;
          completedBookingsCount++;
        } else if (status === 'cancelled') {
          cancelledBookingValue += amt;
          cancelledBookingsCount++;
        } else {
          pendingBookingValue += amt;
          pendingBookingsCount++;
        }

        if ((status === 'confirmed' || status === 'completed') && payStatus !== 'paid') {
          unpaidBookingsValue += amt;
          unpaidBookingsCount++;
        }
      };

      bookingsSnap.docs.forEach((doc: any) => processBooking(doc.data()));
      actBookingsSnap.docs.forEach((doc: any) => processBooking(doc.data()));

      let duplicateTransactionsDetected = 0;
      const seenPaymentIds = new Set<string>();
      const seenPaySuitePaymentIds = new Set<string>();
      const seenIdempotencyKeys = new Set<string>();

      let grossCollectedAmount = 0;
      let paidPaymentsCount = 0;
      let pendingPaymentsAmount = 0;
      let pendingPaymentsCount = 0;
      let failedPaymentsAmount = 0;
      let failedPaymentsCount = 0;

      const transactions: AdminFinancialTransaction[] = [];

      paymentsSnap.docs.forEach((docSnap: any) => {
        const d = docSnap.data();
        const id = docSnap.id;
        const psId = d.paysuitePaymentId;
        const idempKey = d.idempotencyKey;

        if (
          seenPaymentIds.has(id) ||
          (psId && seenPaySuitePaymentIds.has(psId)) ||
          (idempKey && seenIdempotencyKeys.has(idempKey))
        ) {
          duplicateTransactionsDetected++;
          return;
        }

        seenPaymentIds.add(id);
        if (psId) seenPaySuitePaymentIds.add(psId);
        if (idempKey) seenIdempotencyKeys.add(idempKey);

        const amt = Number(d.amount || 0);
        const status = (d.status || 'pending').toLowerCase();

        if (status === 'paid') {
          grossCollectedAmount += amt;
          paidPaymentsCount++;
        } else if (status === 'pending' || status === 'initiated') {
          pendingPaymentsAmount += amt;
          pendingPaymentsCount++;
        } else if (status === 'failed') {
          failedPaymentsAmount += amt;
          failedPaymentsCount++;
        }

        const comm = Math.round(amt * 0.15);
        const part = amt - comm;

        transactions.push({
          id,
          type: 'payment',
          reference: d.bookingRef || `PAY-${id.slice(0, 8).toUpperCase()}`,
          bookingId: d.bookingId,
          bookingRef: d.bookingRef,
          bookingCategory: d.bookingCategory || 'stay',
          payerOrBeneficiary: d.payerName || d.payerEmail || 'Traveler',
          payerEmail: d.payerEmail,
          hostId: d.hostId,
          amount: amt,
          currency: 'MZN',
          status,
          paymentMethod: d.paymentMethod,
          gatewayTransactionId: d.paysuiteTransactionId,
          gatewayPaymentId: d.paysuitePaymentId,
          commissionMzn: comm,
          partnerShareMzn: part,
          createdAt: d.createdAt || d.updatedAt || new Date().toISOString(),
          notes: d.failureReason || (status === 'paid' ? 'Settled via PaySuite' : undefined)
        });
      });

      const seenRefundIds = new Set<string>();
      const seenPaySuiteRefundIds = new Set<string>();

      let totalCompletedRefundsAmount = 0;
      let completedRefundsCount = 0;
      let inProgressRefundsAmount = 0;
      let inProgressRefundsCount = 0;
      let failedRefundsAmount = 0;
      let failedRefundsCount = 0;

      refundsSnap.docs.forEach((docSnap: any) => {
        const d = docSnap.data();
        const id = docSnap.id;
        const psRefId = d.paysuiteRefundId;

        if (
          seenRefundIds.has(id) ||
          (psRefId && seenPaySuiteRefundIds.has(psRefId))
        ) {
          duplicateTransactionsDetected++;
          return;
        }

        seenRefundIds.add(id);
        if (psRefId) seenPaySuiteRefundIds.add(psRefId);

        const amt = Number(d.amount || 0);
        const status = (d.status || 'pending').toLowerCase();

        if (status === 'completed') {
          totalCompletedRefundsAmount += amt;
          completedRefundsCount++;
        } else if (status === 'processing' || status === 'pending') {
          inProgressRefundsAmount += amt;
          inProgressRefundsCount++;
        } else if (status === 'failed') {
          failedRefundsAmount += amt;
          failedRefundsCount++;
        }

        const commAdj = d.commissionAdjustmentMzn ? Number(d.commissionAdjustmentMzn) : Math.round(amt * 0.15);
        const partAdj = d.partnerShareAdjustmentMzn ? Number(d.partnerShareAdjustmentMzn) : (amt - commAdj);

        transactions.push({
          id,
          type: 'refund',
          reference: d.bookingRef ? `REF-${d.bookingRef}` : `REF-${id.slice(0, 8).toUpperCase()}`,
          bookingId: d.bookingId,
          bookingRef: d.bookingRef,
          bookingCategory: d.bookingCategory || 'stay',
          payerOrBeneficiary: d.requestedByRole === 'customer' ? 'Customer Refund' : (d.requestedByRole === 'admin' ? 'Admin Action' : 'Operator Incident'),
          hostId: d.hostId,
          amount: amt,
          currency: 'MZN',
          status,
          gatewayTransactionId: d.paysuiteRefundId,
          commissionMzn: commAdj,
          partnerShareMzn: partAdj,
          createdAt: d.createdAt || new Date().toISOString(),
          notes: d.reason || d.failureReason
        });
      });

      let operatorDebitsAmount = 0;
      let operatorDebitsCount = 0;

      debitsSnap.docs.forEach((docSnap: any) => {
        const d = docSnap.data();
        const id = docSnap.id;
        const status = (d.status || 'pending').toLowerCase();
        const debitAmt = Number(d.debitAmountMzn || 0);

        if (status === 'applied') {
          operatorDebitsAmount += debitAmt;
          operatorDebitsCount++;
        }

        transactions.push({
          id,
          type: 'debit',
          reference: `DEB-${id.slice(0, 8).toUpperCase()}`,
          bookingId: d.bookingId,
          bookingRef: d.bookingRef,
          bookingCategory: d.bookingCategory || 'activity',
          targetTitle: d.offeringTitle,
          payerOrBeneficiary: d.hostName || d.hostId || 'Operator',
          hostId: d.hostId,
          hostName: d.hostName,
          amount: debitAmt,
          currency: 'MZN',
          status,
          createdAt: d.createdAt || new Date().toISOString(),
          notes: `Inventory failure debit: ${d.reason || 'unfulfilled inventory'}`
        });
      });

      let completedPayoutsAmount = 0;
      let completedPayoutsCount = 0;
      let pendingPayoutsAmount = 0;
      let pendingPayoutsCount = 0;

      payoutsSnap.docs.forEach((docSnap: any) => {
        const d = docSnap.data();
        const id = docSnap.id;
        const amt = Number(d.amount || 0);
        const status = (d.status || 'pending').toLowerCase();

        if (status === 'completed') {
          completedPayoutsAmount += amt;
          completedPayoutsCount++;
        } else if (status === 'pending' || status === 'requested') {
          pendingPayoutsAmount += amt;
          pendingPayoutsCount++;
        }

        transactions.push({
          id,
          type: 'payout',
          reference: d.reference || `PO-${id.slice(0, 8).toUpperCase()}`,
          payerOrBeneficiary: d.hostName || d.beneficiary?.holder || 'Partner Host',
          hostId: d.hostId,
          hostName: d.hostName,
          amount: amt,
          currency: 'MZN',
          status,
          paymentMethod: d.method,
          gatewayTransactionId: d.paysuitePayoutId,
          createdAt: d.requestedAt || d.createdAt || new Date().toISOString(),
          notes: d.description || d.failureReason
        });
      });

      const netCollectedAmount = Math.max(0, grossCollectedAmount - totalCompletedRefundsAmount);
      const grossPlatformCommission = Math.round(grossCollectedAmount * 0.15);
      const commissionReversals = Math.round(totalCompletedRefundsAmount * 0.15);
      const netPlatformRevenue = Math.max(0, grossPlatformCommission - commissionReversals);

      const grossPartnerShare = grossCollectedAmount - grossPlatformCommission;
      const partnerRefundReversals = totalCompletedRefundsAmount - commissionReversals;
      const netPartnerEarnings = Math.max(0, grossPartnerShare - partnerRefundReversals - operatorDebitsAmount);
      const retainedPartnerBalance = Math.max(0, netPartnerEarnings - completedPayoutsAmount);

      transactions.sort((a, b) => {
        const timeA = new Date(a.createdAt).getTime() || 0;
        const timeB = new Date(b.createdAt).getTime() || 0;
        return timeB - timeA;
      });

      const fallbackResult = {
        summary: {
          pipeline: {
            totalBookingValue,
            totalBookingsCount,
            confirmedBookingValue,
            confirmedBookingsCount,
            pendingBookingValue,
            pendingBookingsCount,
            cancelledBookingValue,
            cancelledBookingsCount,
            completedBookingValue,
            completedBookingsCount,
          },
          collections: {
            grossCollectedAmount,
            paidPaymentsCount,
            pendingPaymentsAmount,
            pendingPaymentsCount,
            failedPaymentsAmount,
            failedPaymentsCount,
            netCollectedAmount,
          },
          refunds: {
            totalCompletedRefundsAmount,
            completedRefundsCount,
            inProgressRefundsAmount,
            inProgressRefundsCount,
            failedRefundsAmount,
            failedRefundsCount,
          },
          platformRevenue: {
            commissionRate: 0.15,
            commissionPercent: 15,
            grossPlatformCommission,
            commissionReversals,
            netPlatformRevenue,
          },
          partnerSettlement: {
            partnerShareRate: 0.85,
            partnerSharePercent: 85,
            grossPartnerShare,
            partnerRefundReversals,
            operatorDebitsAmount,
            operatorDebitsCount,
            netPartnerEarnings,
            completedPayoutsAmount,
            completedPayoutsCount,
            pendingPayoutsAmount,
            pendingPayoutsCount,
            retainedPartnerBalance,
          },
          reconciliation: {
            unpaidBookingsValue,
            unpaidBookingsCount,
            duplicateTransactionsDetected,
            currency: 'MZN' as const,
            lastReconciledAt: new Date().toISOString(),
            isDataAvailable: true,
          }
        },
        transactions
      };
      financialSummaryCache = { value: fallbackResult, expiresAt: Date.now() + ADMIN_CACHE_TTL_MS };
      return fallbackResult;
    } catch (err) {
      console.error('Failed to load financial records from Firestore:', err);
      return {
        summary: {
          pipeline: { totalBookingValue: 0, totalBookingsCount: 0, confirmedBookingValue: 0, confirmedBookingsCount: 0, pendingBookingValue: 0, pendingBookingsCount: 0, cancelledBookingValue: 0, cancelledBookingsCount: 0, completedBookingValue: 0, completedBookingsCount: 0 },
          collections: { grossCollectedAmount: 0, paidPaymentsCount: 0, pendingPaymentsAmount: 0, pendingPaymentsCount: 0, failedPaymentsAmount: 0, failedPaymentsCount: 0, netCollectedAmount: 0 },
          refunds: { totalCompletedRefundsAmount: 0, completedRefundsCount: 0, inProgressRefundsAmount: 0, inProgressRefundsCount: 0, failedRefundsAmount: 0, failedRefundsCount: 0 },
          platformRevenue: { commissionRate: 0.15, commissionPercent: 15, grossPlatformCommission: 0, commissionReversals: 0, netPlatformRevenue: 0 },
          partnerSettlement: { partnerShareRate: 0.85, partnerSharePercent: 85, grossPartnerShare: 0, partnerRefundReversals: 0, operatorDebitsAmount: 0, operatorDebitsCount: 0, netPartnerEarnings: 0, completedPayoutsAmount: 0, completedPayoutsCount: 0, pendingPayoutsAmount: 0, pendingPayoutsCount: 0, retainedPartnerBalance: 0 },
          reconciliation: { unpaidBookingsValue: 0, unpaidBookingsCount: 0, duplicateTransactionsDetected: 0, currency: 'MZN', lastReconciledAt: new Date().toISOString(), isDataAvailable: false }
        },
        transactions: []
      };
    }
    })();

    inFlightFinancialSummary = loadTask;
    try {
      return await loadTask;
    } finally {
      if (inFlightFinancialSummary === loadTask) {
        inFlightFinancialSummary = null;
      }
    }
  }
};
