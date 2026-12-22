import { doc, getDoc, setDoc, updateDoc, serverTimestamp } from 'firebase/firestore';
import { db } from '../firebase';
import {
  ADMIN_PERMISSIONS,
  AdminPermission,
  MASTER_ADMIN_EMAIL,
} from '../types/adminPermissions';

export const SESSION_PROFILE_KEY_PREFIX = 'mozbook_session_profile_';
export const SESSION_PROFILE_TTL_MS = 5 * 60 * 1000;

const PRIVILEGE_FIELD_DENYLIST = new Set([
  'isAdmin',
  'isMaster',
  'permissions',
  'adminPermissions',
  'hasCustomClaim',
  'tokenClaims',
  'customClaims',
]);

export interface MinimalAuthUser {
  uid: string;
  email: string | null;
  displayName: string | null;
  photoURL: string | null;
}

export interface AuthoritativeAdminAuthUser extends MinimalAuthUser {
  getIdTokenResult: (forceRefresh?: boolean) => Promise<{ claims?: Record<string, any> }>;
  getIdToken: () => Promise<string>;
}

export interface AuthoritativeAdminStatus {
  authorized: boolean;
  customClaimRoleAdmin: boolean;
  isMaster: boolean;
  permissions: AdminPermission[];
  claims: Record<string, any>;
}

export interface CachedSessionProfileRecord {
  uid: string;
  cachedAt: number;
  profile: Record<string, any>;
}

export interface UserProfileSyncDeps {
  getUserDoc?: (uid: string) => Promise<{ exists: () => boolean; data: () => Record<string, any> | undefined }>;
  updateUserDoc?: (uid: string, updates: Record<string, any>) => Promise<void>;
  setUserDoc?: (uid: string, payload: Record<string, any>) => Promise<void>;
  now?: () => number;
}

export interface UserProfileSyncResult {
  profile: Record<string, any>;
  usedFallback: boolean;
  fromCache: boolean;
  quotaExceeded: boolean;
}

/**
 * Extracts a bounded, non-sensitive error code for safe diagnostic warnings
 * without exposing raw stack traces, tokens, or project identifiers.
 */
export function extractSafeErrorCode(error: unknown): string {
  const errObj = error as { code?: unknown } | null | undefined;
  const rawCode = errObj?.code;
  if (typeof rawCode === 'string' && rawCode.trim()) {
    return rawCode.trim().slice(0, 64);
  }
  if (typeof rawCode === 'number') {
    return String(rawCode);
  }
  return 'unknown';
}

function stripPrivilegeFields(record: Record<string, any>): Record<string, any> {
  const clean: Record<string, any> = {};
  for (const [key, value] of Object.entries(record)) {
    if (PRIVILEGE_FIELD_DENYLIST.has(key) || key === 'isFallback') continue;
    clean[key] = value;
  }
  return clean;
}

/**
 * Classifies Firestore errors so quota exhaustion and transient network failures
 * trigger graceful degradation rather than breaking authenticated sessions.
 */
export function classifyFirestoreProfileError(error: unknown): {
  isQuota: boolean;
  isTransient: boolean;
  isPermissionDenied: boolean;
  isRecoverable: boolean;
} {
  const errObj = error as { code?: unknown; message?: unknown } | null | undefined;
  const code = String(errObj?.code || '').toLowerCase();
  const message = String(errObj?.message || error || '').toLowerCase();

  const isQuota =
    code === 'resource-exhausted' ||
    code.includes('resource-exhausted') ||
    code === 'resource_exhausted' ||
    message.includes('quota limit exceeded') ||
    message.includes('quota exceeded') ||
    message.includes('free daily read units') ||
    message.includes('resource-exhausted') ||
    message.includes('resource_exhausted') ||
    message.includes('resource exhausted') ||
    message.includes('429');

  const isTransient =
    code === 'unavailable' ||
    code === 'deadline-exceeded' ||
    code === 'aborted' ||
    message.includes('network') ||
    message.includes('offline') ||
    message.includes('failed to fetch') ||
    message.includes('timeout');

  const isPermissionDenied =
    code === 'permission-denied' ||
    message.includes('permission-denied') ||
    message.includes('missing or insufficient permissions');

  return {
    isQuota,
    isTransient,
    isPermissionDenied,
    isRecoverable: isQuota || isTransient || isPermissionDenied,
  };
}

function getSessionProfileStorageKey(uid: string): string {
  return `${SESSION_PROFILE_KEY_PREFIX}${uid}`;
}

/**
 * Reads a UID-scoped profile snapshot from sessionStorage (automatically wiped on
 * logout/account_switch/new_login via purgeAllUserSessionData).
 */
export function readCachedSessionProfile(
  uid: string,
  options?: { allowExpired?: boolean; now?: number }
): Record<string, any> | null {
  if (!uid || typeof sessionStorage === 'undefined') return null;
  try {
    const raw = sessionStorage.getItem(getSessionProfileStorageKey(uid));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as CachedSessionProfileRecord;
    if (!parsed || parsed.uid !== uid || !parsed.profile || typeof parsed.cachedAt !== 'number') {
      return null;
    }
    if (parsed.profile.uid && parsed.profile.uid !== uid) {
      return null;
    }
    const nowMs = options?.now ?? Date.now();
    if (!options?.allowExpired && nowMs - parsed.cachedAt > SESSION_PROFILE_TTL_MS) {
      return null;
    }
    return stripPrivilegeFields(parsed.profile);
  } catch {
    return null;
  }
}

export function writeCachedSessionProfile(
  uid: string,
  profile: Record<string, any>,
  nowMs: number = Date.now()
): void {
  if (!uid || !profile || typeof sessionStorage === 'undefined') return;
  try {
    // Strip FieldValue sentinels and privilege fields so JSON.stringify stores clean plain display data
    const cleaned = stripPrivilegeFields(profile);
    const serializable: Record<string, any> = {};
    for (const [k, v] of Object.entries(cleaned)) {
      if (v === undefined) continue;
      if (v && typeof v === 'object' && ('_methodName' in v || typeof (v as any).isEqual === 'function')) {
        continue;
      }
      serializable[k] = v;
    }
    const record: CachedSessionProfileRecord = {
      uid,
      cachedAt: nowMs,
      profile: serializable,
    };
    sessionStorage.setItem(getSessionProfileStorageKey(uid), JSON.stringify(record));
  } catch {
    // Ignore sessionStorage quota/availability failures
  }
}

export function buildAuthFallbackProfile(
  user: MinimalAuthUser,
  authorizedAdmin: boolean,
  cachedProfile?: Record<string, any> | null
): Record<string, any> {
  const baseProfile =
    cachedProfile && cachedProfile.uid === user.uid
      ? stripPrivilegeFields(cachedProfile)
      : {};
  const sanitizedCachedRole =
    baseProfile.role === 'admin' && !authorizedAdmin ? 'guest' : baseProfile.role;

  return {
    ...baseProfile,
    uid: user.uid,
    email: user.email ?? baseProfile.email ?? null,
    displayName:
      user.displayName ||
      baseProfile.displayName ||
      (authorizedAdmin ? 'MozBook Administrator' : 'Guest'),
    photoURL: user.photoURL ?? baseProfile.photoURL ?? null,
    role: authorizedAdmin ? 'admin' : sanitizedCachedRole || 'guest',
    isFallback: true,
  };
}

/**
 * Resolves administrator authorization exclusively from authoritative Firebase ID token claims,
 * verified master admin email, and the backend `/api/admin/me` verification endpoint.
 * Never consults cached profile records or sessionStorage.
 */
export async function resolveAuthoritativeAdminStatus(
  currentUser: AuthoritativeAdminAuthUser,
  options: {
    forceTokenRefresh?: boolean;
    fetchFn?: typeof fetch;
  } = {}
): Promise<AuthoritativeAdminStatus> {
  const forceTokenRefresh = options.forceTokenRefresh ?? true;
  const fetchImpl = options.fetchFn ?? fetch;
  let customClaimRoleAdmin = false;
  let claimsObj: Record<string, any> = {};

  try {
    const tokenResult = await currentUser.getIdTokenResult(forceTokenRefresh);
    claimsObj = tokenResult?.claims ? { ...tokenResult.claims } : {};
    if (claimsObj.role === 'admin') {
      customClaimRoleAdmin = true;
    }
  } catch (e) {
    console.warn('[Auth] Could not inspect ID token claims (code:', extractSafeErrorCode(e) + ').');
  }

  const emailIsMaster =
    typeof currentUser.email === 'string' &&
    currentUser.email.toLowerCase() === MASTER_ADMIN_EMAIL.toLowerCase();

  let serverIsAdmin = false;
  let serverIsMaster = false;
  let serverPerms: AdminPermission[] = [];

  try {
    const idToken = await currentUser.getIdToken();
    const resp = await fetchImpl('/api/admin/me', {
      headers: { Authorization: `Bearer ${idToken}` },
    });
    if (resp.ok) {
      const data = await resp.json();
      if (data?.success && data?.admin) {
        serverIsAdmin = true;
        serverIsMaster = Boolean(data.admin.isMaster);
        serverPerms = Array.isArray(data.admin.permissions) ? data.admin.permissions : [];
      }
    }
  } catch (err) {
    console.warn('[Auth] Could not verify /api/admin/me (code:', extractSafeErrorCode(err) + ').');
  }

  const authorized = serverIsAdmin || emailIsMaster || customClaimRoleAdmin;
  const finalIsMaster = serverIsMaster || emailIsMaster;
  const finalPerms =
    serverPerms.length > 0
      ? serverPerms
      : finalIsMaster
        ? (Object.values(ADMIN_PERMISSIONS) as AdminPermission[])
        : [];

  return {
    authorized,
    customClaimRoleAdmin,
    isMaster: finalIsMaster,
    permissions: finalPerms,
    claims: claimsObj,
  };
}

/**
 * Fetches and reconciles `users/{uid}` in Firestore with strict role enforcement,
 * same-session read caching, and graceful fallback when Firestore quota is exhausted.
 */
export async function syncUserProfileResilient(
  user: MinimalAuthUser,
  options: {
    authorizedAdmin: boolean;
    preferSessionCache?: boolean;
  },
  deps?: UserProfileSyncDeps
): Promise<UserProfileSyncResult> {
  const nowMs = deps?.now ? deps.now() : Date.now();
  const getUserDoc = deps?.getUserDoc ?? ((uid: string) => getDoc(doc(db, 'users', uid)));
  const updateUserDoc =
    deps?.updateUserDoc ?? ((uid: string, updates: Record<string, any>) => updateDoc(doc(db, 'users', uid), updates));
  const setUserDoc =
    deps?.setUserDoc ?? ((uid: string, payload: Record<string, any>) => setDoc(doc(db, 'users', uid), payload));

  const cachedFresh = readCachedSessionProfile(user.uid, { allowExpired: false, now: nowMs });
  if (options.preferSessionCache && cachedFresh) {
    // Never trust stale admin elevation if caller is not currently verified admin
    const roleMatchesAuth = options.authorizedAdmin
      ? cachedFresh.role === 'admin'
      : cachedFresh.role !== 'admin';
    if (roleMatchesAuth) {
      return {
        profile: cachedFresh,
        usedFallback: false,
        fromCache: true,
        quotaExceeded: false,
      };
    }
  }

  try {
    const userDoc = await getUserDoc(user.uid);
    if (userDoc.exists()) {
      const data = stripPrivilegeFields({ ...(userDoc.data() || {}) });
      if (!options.authorizedAdmin && data.role === 'admin') {
        await updateUserDoc(user.uid, { role: 'guest' });
        data.role = 'guest';
      } else if (options.authorizedAdmin && data.role !== 'admin') {
        await updateUserDoc(user.uid, { role: 'admin' });
        data.role = 'admin';
      }
      writeCachedSessionProfile(user.uid, data, nowMs);
      return {
        profile: data,
        usedFallback: false,
        fromCache: false,
        quotaExceeded: false,
      };
    }

    const newProfile: Record<string, any> = {
      uid: user.uid,
      email: user.email,
      displayName: user.displayName || (options.authorizedAdmin ? 'MozBook Administrator' : 'Guest'),
      photoURL: user.photoURL || null,
      role: options.authorizedAdmin ? 'admin' : 'guest',
      createdAt: serverTimestamp(),
    };
    await setUserDoc(user.uid, newProfile);
    writeCachedSessionProfile(user.uid, newProfile, nowMs);
    return {
      profile: newProfile,
      usedFallback: false,
      fromCache: false,
      quotaExceeded: false,
    };
  } catch (error) {
    const classification = classifyFirestoreProfileError(error);
    const safeCode = extractSafeErrorCode(error);
    if (classification.isQuota) {
      console.warn(
        '[Auth] Firestore daily quota exceeded while syncing user profile; using authenticated session fallback.'
      );
    } else if (classification.isTransient || classification.isPermissionDenied) {
      console.warn(
        `[Auth] Firestore profile sync unavailable (${safeCode}); using authenticated session fallback.`
      );
    } else {
      console.warn(
        `[Auth] Could not sync Firestore user profile (${safeCode}); using authenticated session fallback.`
      );
    }

    const fallbackCached = readCachedSessionProfile(user.uid, { allowExpired: true, now: nowMs });
    const fallbackProfile = buildAuthFallbackProfile(user, options.authorizedAdmin, fallbackCached);
    return {
      profile: fallbackProfile,
      usedFallback: true,
      fromCache: Boolean(fallbackCached),
      quotaExceeded: classification.isQuota,
    };
  }
}
