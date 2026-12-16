import { describe, it, expect, beforeEach } from 'vitest';
import fs from 'fs';
import path from 'path';
import {
  POST_AUTH_REDIRECT_KEY,
  isPartnerOnboardingOrHostingPath,
  setPostAuthRedirectPath,
  consumePostAuthRedirectPath,
  clearPostAuthRedirectPath,
  purgeAllUserSessionData,
  setFreshAuthNavigationPending,
  consumeFreshAuthNavigationPending
} from '../../src/services/authSessionManager';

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
    }
  };
}

const mockSessionStorage = createMockStorage();
const mockLocalStorage = createMockStorage();

// @ts-ignore
globalThis.sessionStorage = mockSessionStorage;
// @ts-ignore
globalThis.localStorage = mockLocalStorage;

const readSrc = (relPath: string) =>
  fs.readFileSync(path.resolve(__dirname, '../../', relPath), 'utf-8');

describe('MozBookings — Partner Navigation & Authentication Cleanup', () => {
  const navbarContent = readSrc('src/components/Navbar.tsx');
  const homeContent = readSrc('src/pages/Home.tsx');
  const appContent = readSrc('src/App.tsx');
  const authContextContent = readSrc('src/context/AuthContext.tsx');
  const authModalContent = readSrc('src/components/AuthModal.tsx');
  const partnerAuthGateContent = readSrc('src/components/PartnerAuthGate.tsx');
  const partnerOnboardingContent = readSrc('src/pages/PartnerCategorySelection.tsx');
  const partnerDashboardContent = readSrc('src/pages/PartnerDashboard.tsx');
  const hostHubContent = readSrc('src/pages/HostHub.tsx');
  const createListingContent = readSrc('src/pages/CreateListing.tsx');
  const createActivityContent = readSrc('src/pages/CreateActivityTrip.tsx');
  const createTransportContent = readSrc('src/pages/CreateTransport.tsx');
  const dmcOnboardingContent = readSrc('src/pages/DmcOnboarding.tsx');
  const dmcDashboardContent = readSrc('src/pages/DmcDashboard.tsx');
  const createPackageContent = readSrc('src/pages/CreateTravelPackage.tsx');
  const hostVerifyContent = readSrc('src/pages/HostVerificationPage.tsx');
  const adminVerificationsContent = readSrc('src/pages/AdminVerifications.tsx');
  const listingServiceContent = readSrc('src/services/listingService.ts');
  const listingAuthorizationContent = readSrc('src/server/listingAuthorization.ts');

  beforeEach(() => {
    mockSessionStorage.clear();
    mockLocalStorage.clear();
  });

  describe('1. Desktop & Mobile Public Navigation Cleanup', () => {
    it('keeps only "Become a Partner" as the public hosting entry with green styling and ShieldCheck icon', () => {
      // Desktop top bar section before Discover
      const topBarMatch = navbarContent.match(/\{\/\* User Menu \*\/\}[\s\S]*?aria-label="Discover"/);
      expect(topBarMatch).not.toBeNull();
      const topBarSection = topBarMatch![0];

      expect(topBarSection).toContain('Become a Partner');
      expect(topBarSection).toContain('ShieldCheck');
      expect(topBarSection).toContain('#009A60');
      expect(topBarSection).toContain('#e6f7f0');
      expect(topBarSection).not.toContain('Mozbook your home');
      expect(topBarSection).not.toContain('Host Activities & Trips');

      // Logged-out dropdown section (shared on desktop and mobile)
      const loggedOutSectionMatch = navbarContent.match(/\) : \(\s*<div className="overflow-y-auto[\s\S]*?<\/div>\s*\)\}/);
      expect(loggedOutSectionMatch).not.toBeNull();
      const loggedOutSection = loggedOutSectionMatch![0];

      expect(loggedOutSection).toContain('Become a Partner');
      expect(loggedOutSection).toContain('ShieldCheck');
      expect(loggedOutSection).toContain('#009A60');
      expect(loggedOutSection).toContain('#e6f7f0');
      expect(loggedOutSection).toContain('to="/partner"');

      // Duplicate public hosting entries must be removed from logged-out navigation
      expect(loggedOutSection).not.toContain('Mozbook your home');
      expect(loggedOutSection).not.toContain('Host Your Property');
      expect(loggedOutSection).not.toContain('Host Activities & Trips');
      expect(loggedOutSection).not.toContain('Host Portal Hub');
      expect(loggedOutSection).not.toContain('to="/host/create"');
      expect(loggedOutSection).not.toContain('to="/host"');

      // Home page category bar must not show duplicate MozBook your home public hosting link
      expect(homeContent).not.toContain('MozBook your home');
    });
  });

  describe('2. Authentication Gateway & Post-Auth Partner Destination Preservation', () => {
    it('Scenario 1: Logged-out visitor selecting Become a Partner is gated before Partner Onboarding', () => {
      expect(partnerAuthGateContent).toContain('Partner Authentication Required');
      expect(partnerAuthGateContent).toContain('Create an Account');
      expect(partnerAuthGateContent).toContain('Log In');
      expect(partnerAuthGateContent).toContain("handleTriggerAuth('signup')");
      expect(partnerAuthGateContent).toContain("handleTriggerAuth('login')");
      expect(partnerAuthGateContent).toContain('openAuthModal(mode)');

      // PartnerCategorySelection & all partner/hosting pages enforce PartnerAuthGate when !user
      expect(partnerOnboardingContent).toContain('if (authLoading || !user)');
      expect(partnerOnboardingContent).toContain('<PartnerAuthGate');
      expect(hostHubContent).toContain('if (authLoading || !user)');
      expect(hostHubContent).toContain('<PartnerAuthGate');
      expect(createListingContent).toContain('if (authLoading || !user)');
      expect(createListingContent).toContain('<PartnerAuthGate');
      expect(createActivityContent).toContain('if (authLoading || !user)');
      expect(createActivityContent).toContain('<PartnerAuthGate');
      expect(createTransportContent).toContain('if (authLoading || !user)');
      expect(createTransportContent).toContain('<PartnerAuthGate');
      expect(dmcOnboardingContent).toContain('if (authLoading || !user)');
      expect(dmcOnboardingContent).toContain('<PartnerAuthGate');
      expect(dmcDashboardContent).toContain('if (authLoading || !user)');
      expect(dmcDashboardContent).toContain('<PartnerAuthGate');
      expect(createPackageContent).toContain('if (authLoading || !user)');
      expect(createPackageContent).toContain('<PartnerAuthGate');
      expect(hostVerifyContent).toContain('if (authLoading || !user)');
      expect(hostVerifyContent).toContain('<PartnerAuthGate');
      expect(partnerDashboardContent).toContain('<PartnerAuthGate');
    });

    it('Scenario 2 & 3: Create Account and Log In trigger existing Firebase AuthModal and preserve Partner Onboarding destination', () => {
      // Uses existing AuthModal ('signup' and 'login' modes) backed by Firebase Auth
      expect(authModalContent).toContain("authModalMode === 'signup'");
      expect(authModalContent).toContain('Sign up with Google');
      expect(authModalContent).toContain('Continue with Google');

      // Storing partner redirect survives session purge and consumes cleanly upon fresh auth
      setPostAuthRedirectPath('/partner');
      expect(localStorage.getItem(POST_AUTH_REDIRECT_KEY)).toBeTruthy();

      purgeAllUserSessionData();
      setFreshAuthNavigationPending();

      expect(consumeFreshAuthNavigationPending()).toBe(true);
      expect(consumePostAuthRedirectPath()).toBe('/partner');
      // One-time consumption clears the stored redirect
      expect(consumePostAuthRedirectPath()).toBeNull();

      // App.tsx consumes partnerRedirect before falling back to /discover
      expect(appContent).toContain('consumePostAuthRedirectPath');
      expect(appContent).toContain('isPartnerOnboardingOrHostingPath(partnerRedirect)');
    });

    it('rejects non-partner paths from post-auth redirect and clears on logout', () => {
      setPostAuthRedirectPath('/discover');
      expect(consumePostAuthRedirectPath()).toBeNull();

      setPostAuthRedirectPath('https://evil.example.com/phish');
      expect(consumePostAuthRedirectPath()).toBeNull();

      setPostAuthRedirectPath('/partner/transport/create');
      expect(isPartnerOnboardingOrHostingPath('/partner/transport/create')).toBe(true);
      clearPostAuthRedirectPath();
      expect(consumePostAuthRedirectPath()).toBeNull();

      // AuthContext logout must clear pending post-auth redirects
      expect(authContextContent).toContain('clearPostAuthRedirectPath()');
    });
  });

  describe('3. Preserved Partner Onboarding, Dashboard, Verification & Auto-Publication Rules', () => {
    it('Scenario 4: Authenticated Partner Onboarding exposes all 5 canonical categories and multi-category registration', () => {
      expect(partnerOnboardingContent).toContain("key: 'accommodation'");
      expect(partnerOnboardingContent).toContain("key: 'activities'");
      expect(partnerOnboardingContent).toContain("key: 'trips_tours'");
      expect(partnerOnboardingContent).toContain("key: 'transport'");
      expect(partnerOnboardingContent).toContain("key: 'travel_dmc'");
      expect(partnerOnboardingContent).toContain('Multi-service partner');
      expect(partnerOnboardingContent).toContain('showMultiBranchModal');
    });

    it('Scenario 5 & 6: Pending & approved partner tools and authenticated navbar entries remain intact', () => {
      expect(navbarContent).toContain('Partner Business Dashboard');
      expect(navbarContent).toContain('Partner Onboarding');
      expect(navbarContent).toContain('Host Verification (ID & Docs)');
      expect(partnerDashboardContent).toContain('verification?.status === \'verified\'');
      expect(partnerDashboardContent).toContain("'overview' | 'accommodations' | 'activities' | 'trips' | 'transport' | 'bookings' | 'clients' | 'earnings' | 'account'");
    });

    it('Scenario 7, 8 & 9: Admin Verification Portal, pending listing protection, and auto-publication rules remain untouched', () => {
      expect(appContent).toContain('path="/admin/verifications"');
      expect(adminVerificationsContent).toContain('export default function AdminVerifications()');
      expect(listingServiceContent).toContain('evaluateListingAutoPublishEligibility');
      expect(listingAuthorizationContent).toContain("updates.status = 'published'");
      expect(listingAuthorizationContent).toContain("currentStatus === 'pending_verification'");
    });
  });
});
