import React, { createContext, useContext, useEffect, useState } from 'react';
import { 
  onAuthStateChanged, 
  User, 
  signInWithPopup,
  signInWithRedirect,
  getRedirectResult,
  GoogleAuthProvider, 
  signOut
} from 'firebase/auth';
import { auth } from '../firebase';
import { adminService } from '../services/adminService';
import {
  extractSafeErrorCode,
  resolveAuthoritativeAdminStatus,
  syncUserProfileResilient,
} from '../services/userProfileSync';
import { 
  evaluateSessionTransition,
  commitActiveSessionUid,
  setFreshAuthNavigationPending,
  purgeAllUserSessionData,
  clearPostAuthRedirectPath
} from '../services/authSessionManager';

import { 
  ADMIN_PERMISSIONS, 
  AdminPermission, 
  MASTER_ADMIN_EMAIL 
} from '../types/adminPermissions';

export const ADMIN_EMAIL = MASTER_ADMIN_EMAIL;

interface AuthContextType {
  user: User | null;
  profile: any | null;
  isAdmin: boolean;
  isMaster: boolean;
  adminPermissions: AdminPermission[];
  hasPermission: (permission: AdminPermission) => boolean;
  hasCustomClaim: boolean;
  tokenClaims: Record<string, any> | null;
  loading: boolean;
  login: () => Promise<void>;
  loginWithRedirect: () => Promise<void>;
  logout: () => Promise<void>;
  refreshAdminClaims: () => Promise<boolean>;
  isAuthModalOpen: boolean;
  authModalMode: 'login' | 'signup';
  openAuthModal: (mode?: 'login' | 'signup') => void;
  closeAuthModal: () => void;
  authError: string | null;
  clearAuthError: () => void;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [profile, setProfile] = useState<any | null>(null);
  const [isAdmin, setIsAdmin] = useState(false);
  const [isMaster, setIsMaster] = useState(false);
  const [adminPermissions, setAdminPermissions] = useState<AdminPermission[]>([]);
  const [hasCustomClaim, setHasCustomClaim] = useState(false);
  const [tokenClaims, setTokenClaims] = useState<Record<string, any> | null>(null);
  const [loading, setLoading] = useState(true);

  // Authentication Modal & Feedback State
  const [isAuthModalOpen, setIsAuthModalOpen] = useState(false);
  const [authModalMode, setAuthModalMode] = useState<'login' | 'signup'>('login');
  const [authError, setAuthError] = useState<string | null>(null);

  const openAuthModal = (mode: 'login' | 'signup' = 'login') => {
    setAuthModalMode(mode);
    setAuthError(null);
    setIsAuthModalOpen(true);
  };

  const closeAuthModal = () => {
    setIsAuthModalOpen(false);
  };

  const clearAuthError = () => {
    setAuthError(null);
  };

  // Helper to verify ID token claims, master email, and backend authorization
  const evaluateAdminStatus = async (
    currentUser: User,
    options: { forceTokenRefresh?: boolean } = {}
  ) => {
    const status = await resolveAuthoritativeAdminStatus(currentUser, {
      forceTokenRefresh: options.forceTokenRefresh ?? true,
    });

    setIsAdmin(status.authorized);
    setIsMaster(status.isMaster);
    setAdminPermissions(status.permissions);
    setHasCustomClaim(status.customClaimRoleAdmin);
    setTokenClaims(status.claims);

    return {
      authorized: status.authorized,
      customClaimRoleAdmin: status.customClaimRoleAdmin,
      isMaster: status.isMaster,
      permissions: status.permissions,
    };
  };

  useEffect(() => {
    let isMounted = true;
    let activeAuthSeq = 0;

    const unsubscribe = onAuthStateChanged(auth, async (currentUser) => {
      const seq = ++activeAuthSeq;
      const isStale = () => !isMounted || seq !== activeAuthSeq;

      // CRITICAL: Immediately clear previous authorization state and set loading
      // so no intermediate render can ever inherit previous user's admin privileges
      setLoading(true);
      setIsAdmin(false);
      setIsMaster(false);
      setAdminPermissions([]);
      setHasCustomClaim(false);
      setTokenClaims(null);
      setProfile(null);
      setUser(currentUser);

      const transition = evaluateSessionTransition(currentUser ? currentUser.uid : null);

      if (transition.type === 'account_switch') {
        // Account Switch: Different user signed in than previous session -> wipe previous user session data
        purgeAllUserSessionData();
        commitActiveSessionUid(currentUser!.uid);
        setFreshAuthNavigationPending();
      } else if (transition.type === 'new_login') {
        // Fresh Login from unauthenticated state
        purgeAllUserSessionData();
        commitActiveSessionUid(currentUser!.uid);
        setFreshAuthNavigationPending();
      } else if (transition.type === 'logged_out') {
        // Logged out
        purgeAllUserSessionData();
        commitActiveSessionUid(null);
      } else {
        // same_session (page refresh by same authenticated user in same tab)
        commitActiveSessionUid(currentUser!.uid);
      }

      if (currentUser) {
        let authorized = false;
        try {
          const adminStatus = await evaluateAdminStatus(currentUser, {
            forceTokenRefresh: transition.type !== 'same_session',
          });
          if (isStale()) return;
          authorized = adminStatus.authorized;
        } catch (adminErr) {
          if (isStale()) return;
          console.warn(
            `[Auth] Could not evaluate admin authorization (${extractSafeErrorCode(adminErr)}).`
          );
          authorized = false;
          setIsAdmin(false);
          setIsMaster(false);
          setAdminPermissions([]);
        }

        // Fetch or sync user profile in Firestore with graceful quota/offline fallback.
        // Never resets already-verified admin claims when Firestore profile read fails.
        const syncResult = await syncUserProfileResilient(
          {
            uid: currentUser.uid,
            email: currentUser.email,
            displayName: currentUser.displayName,
            photoURL: currentUser.photoURL,
          },
          {
            authorizedAdmin: authorized,
            preferSessionCache: transition.type === 'same_session',
          }
        );
        if (isStale()) return;
        setProfile(syncResult.profile);

        // Non-admin account: flush any leftover admin audit cache
        if (!authorized) {
          try {
            localStorage.removeItem('mozbook_admin_audit_logs_cache');
          } catch {
            // ignore
          }
        }
      } else {
        setProfile(null);
        setIsAdmin(false);
        setIsMaster(false);
        setAdminPermissions([]);
        setHasCustomClaim(false);
        setTokenClaims(null);
        try {
          localStorage.removeItem('mozbook_admin_audit_logs_cache');
        } catch {
          // ignore
        }
      }
      if (!isStale()) {
        setLoading(false);
      }
    });

    // Process redirect sign-in result if returning from a redirect authentication flow
    getRedirectResult(auth)
      .then(async (credential) => {
        if (credential?.user && isMounted) {
          purgeAllUserSessionData();
          commitActiveSessionUid(credential.user.uid);
          setFreshAuthNavigationPending();
          setIsAuthModalOpen(false);
        }
      })
      .catch((redirectErr: any) => {
        console.warn(
          `[Auth] Redirect sign-in inspection (${extractSafeErrorCode(redirectErr)}).`
        );
        if (redirectErr?.code && isMounted) {
          setAuthError(redirectErr.message || 'Redirect authentication failed');
        }
      });

    return () => {
      isMounted = false;
      unsubscribe();
    };
  }, []);

  // Retry profile sync once when connectivity restores if the current session is on fallback
  useEffect(() => {
    if (!user || !profile?.isFallback || typeof window === 'undefined') return;
    let active = true;
    const handleOnlineRecovery = async () => {
      const currentUser = auth.currentUser;
      if (!active || !currentUser || currentUser.uid !== user.uid) return;
      const retryResult = await syncUserProfileResilient(
        {
          uid: currentUser.uid,
          email: currentUser.email,
          displayName: currentUser.displayName,
          photoURL: currentUser.photoURL,
        },
        {
          authorizedAdmin: isAdmin,
          preferSessionCache: false,
        }
      );
      if (active && !retryResult.usedFallback) {
        setProfile(retryResult.profile);
      }
    };
    window.addEventListener('online', handleOnlineRecovery);
    return () => {
      active = false;
      window.removeEventListener('online', handleOnlineRecovery);
    };
  }, [user?.uid, profile?.isFallback, isAdmin]);

  const loginWithRedirect = async () => {
    const provider = new GoogleAuthProvider();
    provider.setCustomParameters({ prompt: 'select_account' });
    setLoading(true);
    setAuthError(null);
    try {
      await signInWithRedirect(auth, provider);
    } catch (error: any) {
      setLoading(false);
      console.error("Redirect login error:", error);
      setAuthError(error?.message || 'Failed to initiate redirect sign-in');
      throw error;
    }
  };

  const login = async () => {
    const provider = new GoogleAuthProvider();
    provider.setCustomParameters({ prompt: 'select_account' });
    setLoading(true);
    setAuthError(null);
    setIsAdmin(false);
    setHasCustomClaim(false);
    setTokenClaims(null);
    setProfile(null);
    try {
      const userCredential = await signInWithPopup(auth, provider);
      const signedInUser = userCredential.user;

      if (signedInUser) {
        setIsAuthModalOpen(false);
        setAuthError(null);

        // Enforce platform-wide rule: purge prior session data, mark fresh auth
        purgeAllUserSessionData();
        commitActiveSessionUid(signedInUser.uid);
        setFreshAuthNavigationPending();

        // Evaluate admin status on fresh interactive credential
        const { authorized } = await evaluateAdminStatus(signedInUser);

        // Only log ADMIN_LOGIN after explicit successful Google popup sign-in
        // AND when the user is confirmed as an authorized administrator.
        if (authorized && signedInUser.email) {
          try {
            await adminService.logAdminAction(
              signedInUser.uid,
              signedInUser.email,
              'ADMIN_LOGIN',
              'AUTHENTICATION',
              'User',
              signedInUser.uid,
              { 
                provider: 'google.com', 
                authMethod: 'interactive_popup',
                role: 'admin'
              }
            );
          } catch (auditErr) {
            console.warn('Failed to record ADMIN_LOGIN audit event:', auditErr);
          }
        }
      }
    } catch (error: any) {
      setLoading(false);
      const errorCode = error?.code || '';
      const errorMsg = error?.message || '';
      console.error("Google login error:", error);

      let userMsg = errorMsg;
      if (errorCode === 'auth/unauthorized-domain') {
        userMsg = 'This domain (mozbookings.com) is not authorized in Firebase Console -> Authentication -> Settings -> Authorized Domains.';
      } else if (errorCode === 'auth/popup-blocked') {
        userMsg = 'Google Sign-in popup was blocked by your browser. Please allow popups or use redirect sign-in.';
      } else if (errorCode === 'auth/popup-closed-by-user') {
        userMsg = 'Sign-in cancelled: The Google popup window was closed.';
      }
      setAuthError(userMsg);
      throw error;
    }
  };

  const logout = async () => {
    setLoading(true);
    setIsAdmin(false);
    setIsMaster(false);
    setAdminPermissions([]);
    setHasCustomClaim(false);
    setTokenClaims(null);
    setProfile(null);
    setUser(null);
    setIsAuthModalOpen(false);
    setAuthError(null);
    
    // Platform-wide rule: purge all cached data and set transition
    purgeAllUserSessionData();
    clearPostAuthRedirectPath();
    commitActiveSessionUid(null);
    setFreshAuthNavigationPending();

    try {
      await signOut(auth);
    } catch (error) {
      console.error("Logout error:", error);
      throw error;
    } finally {
      setLoading(false);
    }
  };

  const refreshAdminClaims = async (): Promise<boolean> => {
    const currentUser = auth.currentUser;
    if (!currentUser) return false;
    const { authorized } = await evaluateAdminStatus(currentUser, { forceTokenRefresh: true });
    if (profile?.isFallback) {
      const retryResult = await syncUserProfileResilient(
        {
          uid: currentUser.uid,
          email: currentUser.email,
          displayName: currentUser.displayName,
          photoURL: currentUser.photoURL,
        },
        {
          authorizedAdmin: authorized,
          preferSessionCache: false,
        }
      );
      setProfile(retryResult.profile);
    }
    return authorized;
  };

  const hasPermission = (permission: AdminPermission): boolean => {
    if (!isAdmin) return false;
    if (isMaster) return true;
    return adminPermissions.includes(permission);
  };

  return (
    <AuthContext.Provider value={{ 
      user, 
      profile, 
      isAdmin, 
      isMaster,
      adminPermissions, 
      hasPermission, 
      hasCustomClaim, 
      tokenClaims, 
      loading, 
      login, 
      loginWithRedirect,
      logout, 
      refreshAdminClaims,
      isAuthModalOpen,
      authModalMode,
      openAuthModal,
      closeAuthModal,
      authError,
      clearAuthError
    }}>
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const context = useContext(AuthContext);
  if (context === undefined) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
}
