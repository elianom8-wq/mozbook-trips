import fs from 'fs';
import path from 'path';
import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import {
  classifyFirestoreProfileError,
  extractSafeErrorCode,
  resolveAuthoritativeAdminStatus,
  syncUserProfileResilient,
  readCachedSessionProfile,
  SESSION_PROFILE_KEY_PREFIX,
  SESSION_PROFILE_TTL_MS,
} from '../../src/services/userProfileSync';
import {
  evaluateSessionTransition,
  commitActiveSessionUid,
  purgeAllUserSessionData,
  terminateAllSessionSubscriptions,
  ACTIVE_SESSION_UID_KEY,
} from '../../src/services/authSessionManager';
import { ADMIN_PERMISSIONS, MASTER_ADMIN_EMAIL } from '../../src/types/adminPermissions';

function createMockStorage(): Storage {
  let store: Record<string, string> = {};
  return {
    getItem: (key: string) => (key in store ? store[key] : null),
    setItem: (key: string, value: string) => {
      store[key] = String(value);
    },
    removeItem: (key: string) => {
      delete store[key];
    },
    clear: () => {
      store = {};
    },
    key: (index: number) => Object.keys(store)[index] || null,
    get length() {
      return Object.keys(store).length;
    },
  };
}

const mockSessionStorage = createMockStorage();
const mockLocalStorage = createMockStorage();

// @ts-ignore
globalThis.sessionStorage = mockSessionStorage;
// @ts-ignore
globalThis.localStorage = mockLocalStorage;

const EXACT_QUOTA_ERROR_MESSAGE =
  "FirebaseError: Quota limit exceeded. Retry after quota limits are reset or enable billing for this project to avoid quota checks. Cause - Quota exceeded for quota metric 'Free daily read units per project (free tier database)' and limit 'Free daily read units per project (free tier database) per day' of service 'firestore.googleapis.com' for consumer 'project_number:20944919396'. This database cannot exceed free quota limits even when a billing instrument is enabled.";

describe('Authentication & Firestore Quota Fix Verification (Checks 1-10)', () => {
  beforeEach(() => {
    mockSessionStorage.clear();
    mockLocalStorage.clear();
    terminateAllSessionSubscriptions();
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('1 & 8. Restores same_session reload efficiently while isolating new_login, logged_out, and account_switch', async () => {
    // Fresh login
    const newLogin = evaluateSessionTransition('user_a');
    expect(newLogin.type).toBe('new_login');
    commitActiveSessionUid('user_a');

    const getUserDoc = vi.fn().mockResolvedValue({
      exists: () => true,
      data: () => ({ uid: 'user_a', role: 'host', displayName: 'Host A' }),
    });

    const firstSync = await syncUserProfileResilient(
      { uid: 'user_a', email: 'a@moz.com', displayName: 'Host A', photoURL: null },
      { authorizedAdmin: false, preferSessionCache: false },
      { getUserDoc, now: () => 1_000_000 }
    );
    expect(firstSync.fromCache).toBe(false);
    expect(getUserDoc).toHaveBeenCalledTimes(1);

    // Page reload as same user -> same_session + cache hit
    const reloadTransition = evaluateSessionTransition('user_a');
    expect(reloadTransition.type).toBe('same_session');

    const reloadSync = await syncUserProfileResilient(
      { uid: 'user_a', email: 'a@moz.com', displayName: 'Host A', photoURL: null },
      { authorizedAdmin: false, preferSessionCache: true },
      { getUserDoc, now: () => 1_060_000 }
    );
    expect(reloadSync.fromCache).toBe(true);
    expect(reloadSync.profile.role).toBe('host');
    expect(getUserDoc).toHaveBeenCalledTimes(1);

    // Account switch to user_b -> must purge user_a cache and read Firestore fresh
    const switchTransition = evaluateSessionTransition('user_b');
    expect(switchTransition.type).toBe('account_switch');
    purgeAllUserSessionData();
    commitActiveSessionUid('user_b');

    expect(readCachedSessionProfile('user_a', { allowExpired: true })).toBeNull();

    // Sign out -> logged_out
    const logoutTransition = evaluateSessionTransition(null);
    expect(logoutTransition.type).toBe('logged_out');
    purgeAllUserSessionData();
    commitActiveSessionUid(null);
    expect(sessionStorage.getItem(ACTIVE_SESSION_UID_KEY)).toBeNull();
  });

  it('2 & 3. RESOURCE_EXHAUSTED errors do not sign users out and derive safe fallback profile from Firebase Auth user', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const quotaErr = Object.assign(new Error(EXACT_QUOTA_ERROR_MESSAGE), {
      code: 'resource-exhausted',
    });
    expect(classifyFirestoreProfileError(quotaErr).isQuota).toBe(true);

    const adminAuthUser = {
      uid: 'master_uid_01',
      email: MASTER_ADMIN_EMAIL,
      displayName: 'MozBook Master',
      photoURL: 'https://example.com/master.png',
      getIdTokenResult: vi.fn().mockResolvedValue({ claims: { role: 'admin' } }),
      getIdToken: vi.fn().mockResolvedValue('valid-id-token'),
    };

    const adminStatus = await resolveAuthoritativeAdminStatus(adminAuthUser, {
      forceTokenRefresh: false,
      fetchFn: vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          success: true,
          admin: { isMaster: true, permissions: Object.values(ADMIN_PERMISSIONS) },
        }),
      }) as unknown as typeof fetch,
    });

    expect(adminStatus.authorized).toBe(true);
    expect(adminStatus.isMaster).toBe(true);

    const syncResult = await syncUserProfileResilient(
      adminAuthUser,
      { authorizedAdmin: adminStatus.authorized, preferSessionCache: true },
      { getUserDoc: vi.fn().mockRejectedValue(quotaErr) }
    );

    expect(errorSpy).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(syncResult.usedFallback).toBe(true);
    expect(syncResult.quotaExceeded).toBe(true);
    expect(syncResult.profile).toEqual({
      uid: 'master_uid_01',
      email: MASTER_ADMIN_EMAIL,
      displayName: 'MozBook Master',
      photoURL: 'https://example.com/master.png',
      role: 'admin',
      isFallback: true,
    });
    // Fallback profile must NEVER be persisted to sessionStorage cache
    expect(readCachedSessionProfile('master_uid_01', { allowExpired: true })).toBeNull();
  });

  it('4. Cached profile reads are strictly UID-scoped and reject cross-account mismatched UID payloads', () => {
    // Attempt cross-account cache poisoning inside user_b's slot with user_a payload
    sessionStorage.setItem(
      `${SESSION_PROFILE_KEY_PREFIX}user_b`,
      JSON.stringify({
        uid: 'user_a',
        cachedAt: 1_000_000,
        profile: { uid: 'user_a', email: 'victim@moz.com', role: 'host' },
      })
    );
    expect(readCachedSessionProfile('user_b', { allowExpired: true, now: 1_000_500 })).toBeNull();

    // Also reject inner profile.uid mismatch
    sessionStorage.setItem(
      `${SESSION_PROFILE_KEY_PREFIX}user_b`,
      JSON.stringify({
        uid: 'user_b',
        cachedAt: 1_000_000,
        profile: { uid: 'user_a', email: 'victim@moz.com', role: 'host' },
      })
    );
    expect(readCachedSessionProfile('user_b', { allowExpired: true, now: 1_000_500 })).toBeNull();

    // Expired cache is ignored when allowExpired is false
    sessionStorage.setItem(
      `${SESSION_PROFILE_KEY_PREFIX}user_b`,
      JSON.stringify({
        uid: 'user_b',
        cachedAt: 1_000_000,
        profile: { uid: 'user_b', role: 'guest' },
      })
    );
    expect(
      readCachedSessionProfile('user_b', {
        allowExpired: false,
        now: 1_000_000 + SESSION_PROFILE_TTL_MS + 1,
      })
    ).toBeNull();
  });

  it('5 & 6. Admin permissions cannot be forged via tampered cache/fallback and remain strictly bound to authoritative checks', async () => {
    // Tamper sessionStorage with fake admin privilege fields
    sessionStorage.setItem(
      `${SESSION_PROFILE_KEY_PREFIX}attacker_uid`,
      JSON.stringify({
        uid: 'attacker_uid',
        cachedAt: 1_000_000,
        profile: {
          uid: 'attacker_uid',
          role: 'admin',
          isAdmin: true,
          isMaster: true,
          permissions: ['SYSTEM_CONFIG', 'FINANCIALS_MANAGE'],
          customClaims: { role: 'admin' },
        },
      })
    );

    // Stripped when read
    const readBack = readCachedSessionProfile('attacker_uid', { allowExpired: true, now: 1_000_100 });
    expect(readBack).not.toBeNull();
    expect(readBack?.isAdmin).toBeUndefined();
    expect(readBack?.isMaster).toBeUndefined();
    expect(readBack?.permissions).toBeUndefined();
    expect(readBack?.customClaims).toBeUndefined();

    // Authoritative resolver ignores sessionStorage completely & fails closed when server denies
    const attackerAuth = {
      uid: 'attacker_uid',
      email: 'attacker@example.com',
      displayName: 'Attacker',
      photoURL: null,
      getIdTokenResult: vi.fn().mockResolvedValue({ claims: {} }),
      getIdToken: vi.fn().mockResolvedValue('attacker-token'),
    };
    const adminResult = await resolveAuthoritativeAdminStatus(attackerAuth, {
      forceTokenRefresh: true,
      fetchFn: vi.fn().mockResolvedValue({
        ok: false,
        status: 403,
        json: async () => ({ success: false }),
      }) as unknown as typeof fetch,
    });
    expect(adminResult.authorized).toBe(false);
    expect(adminResult.isMaster).toBe(false);
    expect(adminResult.permissions).toEqual([]);

    // Fallback sync also downgrades role to guest and omits any forged privilege fields
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const quotaErr = Object.assign(new Error(EXACT_QUOTA_ERROR_MESSAGE), {
      code: 'resource-exhausted',
    });
    const synced = await syncUserProfileResilient(
      attackerAuth,
      { authorizedAdmin: adminResult.authorized, preferSessionCache: true },
      { getUserDoc: vi.fn().mockRejectedValue(quotaErr), now: () => 1_000_100 }
    );
    expect(synced.profile.role).toBe('guest');
    expect(synced.profile.isAdmin).toBeUndefined();
    expect(synced.profile.isMaster).toBeUndefined();
    expect(synced.profile.permissions).toBeUndefined();
  });

  it('6b. Sub-admin authorization succeeds authoritatively via /api/admin/me without holding master privileges', async () => {
    const subAdminAuth = {
      uid: 'sub_admin_uid',
      email: 'ops@mozbook.mz',
      displayName: 'Ops Lead',
      photoURL: null,
      getIdTokenResult: vi.fn().mockResolvedValue({ claims: {} }),
      getIdToken: vi.fn().mockResolvedValue('sub-admin-jwt'),
    };
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        success: true,
        admin: {
          isMaster: false,
          permissions: [ADMIN_PERMISSIONS.VERIFICATIONS_VERIFY, ADMIN_PERMISSIONS.HOSTS_VIEW],
        },
      }),
    });

    const status = await resolveAuthoritativeAdminStatus(subAdminAuth, {
      forceTokenRefresh: true,
      fetchFn: fetchMock as unknown as typeof fetch,
    });

    expect(fetchMock).toHaveBeenCalledWith('/api/admin/me', {
      headers: { Authorization: 'Bearer sub-admin-jwt' },
    });
    expect(status.authorized).toBe(true);
    expect(status.isMaster).toBe(false);
    expect(status.permissions).toEqual([
      ADMIN_PERMISSIONS.VERIFICATIONS_VERIFY,
      ADMIN_PERMISSIONS.HOSTS_VIEW,
    ]);
  });

  it('7. Profile synchronization retries against Firestore and clears fallback once quota becomes available', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const quotaErr = Object.assign(new Error(EXACT_QUOTA_ERROR_MESSAGE), {
      code: 'resource-exhausted',
    });

    const getUserDoc = vi
      .fn()
      .mockRejectedValueOnce(quotaErr)
      .mockResolvedValueOnce({
        exists: () => true,
        data: () => ({
          uid: 'host_77',
          email: 'host77@moz.com',
          displayName: 'Villa Manager',
          role: 'host',
          verificationStatus: 'verified',
        }),
      });

    const user = {
      uid: 'host_77',
      email: 'host77@moz.com',
      displayName: 'Villa Manager',
      photoURL: null,
    };

    // Attempt 1: hits Firestore quota -> falls back cleanly without poisoning cache
    const attempt1 = await syncUserProfileResilient(
      user,
      { authorizedAdmin: false, preferSessionCache: true },
      { getUserDoc, now: () => 2_000_000 }
    );
    expect(attempt1.usedFallback).toBe(true);
    expect(attempt1.quotaExceeded).toBe(true);
    expect(attempt1.profile.isFallback).toBe(true);
    expect(getUserDoc).toHaveBeenCalledTimes(1);

    // Attempt 2: quota lifted -> even with preferSessionCache=true, retries Firestore and restores real doc
    const attempt2 = await syncUserProfileResilient(
      user,
      { authorizedAdmin: false, preferSessionCache: true },
      { getUserDoc, now: () => 2_010_000 }
    );
    expect(getUserDoc).toHaveBeenCalledTimes(2);
    expect(attempt2.usedFallback).toBe(false);
    expect(attempt2.quotaExceeded).toBe(false);
    expect(attempt2.profile.isFallback).toBeUndefined();
    expect(attempt2.profile.role).toBe('host');
    expect(attempt2.profile.verificationStatus).toBe('verified');
  });

  it('9. Warnings are non-fatal and never expose raw tokens, project numbers, or stack traces', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const sensitiveQuotaErr = Object.assign(
      new Error(`${EXACT_QUOTA_ERROR_MESSAGE} Bearer super-secret-jwt-token`),
      { code: 'resource-exhausted' }
    );
    const sensitiveNetErr = Object.assign(
      new Error('Failed fetch with Authorization: Bearer super-secret-jwt-token for project_number:20944919396'),
      { code: 'unavailable' }
    );

    await syncUserProfileResilient(
      { uid: 'u_log', email: 'u@moz.com', displayName: 'U', photoURL: null },
      { authorizedAdmin: false, preferSessionCache: false },
      { getUserDoc: vi.fn().mockRejectedValue(sensitiveQuotaErr) }
    );

    await syncUserProfileResilient(
      { uid: 'u_log2', email: 'u2@moz.com', displayName: 'U2', photoURL: null },
      { authorizedAdmin: false, preferSessionCache: false },
      { getUserDoc: vi.fn().mockRejectedValue(sensitiveNetErr) }
    );

    expect(errorSpy).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalledTimes(2);
    for (const call of warnSpy.mock.calls) {
      expect(call.length).toBe(1);
      const msg = String(call[0]);
      expect(msg).not.toContain('20944919396');
      expect(msg).not.toContain('super-secret-jwt-token');
      expect(msg).not.toContain('Bearer');
    }

    expect(extractSafeErrorCode({ code: 'permission-denied' })).toBe('permission-denied');
    expect(extractSafeErrorCode(new Error('raw error without code'))).toBe('unknown');
  });

  it('10. Customer & host profile lifecycle + AuthContext async race protection remain intact', async () => {
    // New customer profile creation
    const setUserDoc = vi.fn().mockResolvedValue(undefined);
    const created = await syncUserProfileResilient(
      { uid: 'cust_new', email: 'cust@moz.com', displayName: 'New Traveler', photoURL: null },
      { authorizedAdmin: false, preferSessionCache: false },
      {
        getUserDoc: vi.fn().mockResolvedValue({ exists: () => false, data: () => undefined }),
        setUserDoc,
      }
    );
    expect(setUserDoc).toHaveBeenCalledTimes(1);
    expect(created.profile.role).toBe('guest');

    // Forged Firestore role:'admin' is downgraded for non-admin; missing role:'admin' is elevated for verified admin
    const updateUserDoc = vi.fn().mockResolvedValue(undefined);
    const stripped = await syncUserProfileResilient(
      { uid: 'u_forged', email: 'u@moz.com', displayName: 'U', photoURL: null },
      { authorizedAdmin: false, preferSessionCache: false },
      {
        getUserDoc: vi.fn().mockResolvedValue({ exists: () => true, data: () => ({ uid: 'u_forged', role: 'admin' }) }),
        updateUserDoc,
      }
    );
    expect(updateUserDoc).toHaveBeenCalledWith('u_forged', { role: 'guest' });
    expect(stripped.profile.role).toBe('guest');

    const updateAdminDoc = vi.fn().mockResolvedValue(undefined);
    const elevated = await syncUserProfileResilient(
      { uid: 'adm_real', email: MASTER_ADMIN_EMAIL, displayName: 'Admin', photoURL: null },
      { authorizedAdmin: true, preferSessionCache: false },
      {
        getUserDoc: vi.fn().mockResolvedValue({ exists: () => true, data: () => ({ uid: 'adm_real', role: 'guest' }) }),
        updateUserDoc: updateAdminDoc,
      }
    );
    expect(updateAdminDoc).toHaveBeenCalledWith('adm_real', { role: 'admin' });
    expect(elevated.profile.role).toBe('admin');

    // Structural verification of AuthContext guards against stale async closures & recovery listeners
    const authCtxSource = fs.readFileSync(
      path.resolve(__dirname, '../../src/context/AuthContext.tsx'),
      'utf-8'
    );
    expect(authCtxSource).toContain('activeAuthSeq');
    expect(authCtxSource).toContain('if (isStale()) return;');
    expect(authCtxSource).toContain('resolveAuthoritativeAdminStatus');
    expect(authCtxSource).toContain('syncUserProfileResilient');
    expect(authCtxSource).toContain("addEventListener('online'");
  });
});
