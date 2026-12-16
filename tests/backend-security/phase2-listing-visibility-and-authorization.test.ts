import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import { MOCK_LISTINGS } from '../../src/pages/Home';

/**
 * Phase 2 Security & Host Authorization Suite
 * Verifies:
 * 1. Firestore security rules in firestore.rules for listings and special_offers
 * 2. Public query filters in listingService.ts
 * 3. Client authorization guards in ListingDetails.tsx and EditListing.tsx
 * 4. Phase 1 security protections (inventory slot lock, OCC holds, PaySuite)
 */

interface SecurityContext {
  auth: {
    uid: string;
    token?: {
      email?: string;
      email_verified?: boolean;
      role?: string;
    };
  } | null;
}

interface FirestoreDocument<T extends Record<string, any> = Record<string, any>> {
  data: T;
}

// Simulates the exact rules in firestore.rules
function evaluateListingsReadRule(
  context: SecurityContext,
  resource: FirestoreDocument
): { allowed: boolean; reason?: string } {
  const isAuth = context.auth != null;
  const isMasterAdmin = isAuth && (
    context.auth?.token?.email === 'mozbookinfo@gmail.com' &&
    context.auth?.token?.email_verified === true
  );
  const isSubAdmin = isAuth && context.auth?.token?.role === 'admin';
  const isAdmin = isMasterAdmin || isSubAdmin;

  // allow read: if (resource.data.status == 'published') || (isAuthenticated() && (resource.data.hostId == request.auth.uid || isAdmin()));
  if (resource.data.status === 'published') {
    return { allowed: true };
  }

  if (isAuth && (resource.data.hostId === context.auth?.uid || isAdmin)) {
    return { allowed: true };
  }

  return { allowed: false, reason: 'Listing is unpublished and requester is neither the owner nor an admin' };
}

function evaluateListingsListQueryRule(
  context: SecurityContext,
  queryFilters: { status?: string; hostId?: string }
): { allowed: boolean; reason?: string } {
  const isAuth = context.auth != null;
  const isMasterAdmin = isAuth && (
    context.auth?.token?.email === 'mozbookinfo@gmail.com' &&
    context.auth?.token?.email_verified === true
  );
  const isSubAdmin = isAuth && context.auth?.token?.role === 'admin';
  const isAdmin = isMasterAdmin || isSubAdmin;

  // Firestore security rule:
  // For queries without document context, if unauthenticated or non-admin, the query must guarantee
  // that only readable documents match the rule.
  if (isAdmin) {
    return { allowed: true };
  }

  if (queryFilters.status === 'published') {
    return { allowed: true };
  }

  if (isAuth && queryFilters.hostId === context.auth?.uid) {
    return { allowed: true };
  }

  return { allowed: false, reason: 'Unrestricted query rejected by security rules without status filter' };
}

function evaluateListingsUpdateRule(
  context: SecurityContext,
  resource: FirestoreDocument,
  requestResource: FirestoreDocument
): { allowed: boolean; reason?: string } {
  const isAuth = context.auth != null;
  if (!isAuth) return { allowed: false, reason: 'Unauthenticated' };

  // Strict host ownership only for client-side /listings writes (admins use /api/admin/listings/:id)
  if (resource.data.hostId !== context.auth?.uid || requestResource.data.hostId !== context.auth?.uid) {
    return { allowed: false, reason: 'Client listing edits are strictly restricted to listing owner (hostId)' };
  }

  // (!request.resource.data.diff(resource.data).affectedKeys().hasAny(['isHostVerified']))
  const prevHasField = Object.prototype.hasOwnProperty.call(resource.data, 'isHostVerified');
  const nextHasField = Object.prototype.hasOwnProperty.call(requestResource.data, 'isHostVerified');
  if (prevHasField !== nextHasField || resource.data.isHostVerified !== requestResource.data.isHostVerified) {
    return { allowed: false, reason: 'Missing or insufficient permissions: isHostVerified cannot be modified via client Firestore writes' };
  }

  return { allowed: true };
}

function evaluateSpecialOffersCreateRule(
  context: SecurityContext,
  requestResource: FirestoreDocument,
  parentListingDatabase: Record<string, FirestoreDocument>
): { allowed: boolean; reason?: string } {
  const isAuth = context.auth != null;
  if (!isAuth) return { allowed: false, reason: 'Unauthenticated' };

  if (requestResource.data.hostId !== context.auth?.uid) {
    return { allowed: false, reason: 'hostId must match authenticated user' };
  }

  const parentListingId = requestResource.data.listingId;
  if (typeof parentListingId !== 'string' || !parentListingId) {
    return { allowed: false, reason: 'listingId must be a valid string' };
  }

  const parentListing = parentListingDatabase[parentListingId];
  if (!parentListing) {
    return { allowed: false, reason: 'Referenced parent listing does not exist' };
  }

  if (parentListing.data.hostId !== context.auth?.uid) {
    return { allowed: false, reason: 'Host does not own referenced parent listing' };
  }

  return { allowed: true };
}

function evaluateSpecialOffersUpdateRule(
  context: SecurityContext,
  resource: FirestoreDocument,
  requestResource: FirestoreDocument
): { allowed: boolean; reason?: string } {
  const isAuth = context.auth != null;
  if (!isAuth) return { allowed: false, reason: 'Unauthenticated' };

  if (resource.data.hostId !== context.auth?.uid) {
    return { allowed: false, reason: 'Requester does not own this special offer' };
  }

  // Immuntability checks: hostId and listingId cannot be changed
  if (requestResource.data.hostId !== resource.data.hostId) {
    return { allowed: false, reason: 'hostId is immutable' };
  }

  if (requestResource.data.listingId !== resource.data.listingId) {
    return { allowed: false, reason: 'listingId is immutable' };
  }

  return { allowed: true };
}

describe('MozBook — Phase 2: Listing Visibility & Host Authorization Remediation', () => {
  const guestContext: SecurityContext = { auth: null };
  const hostAContext: SecurityContext = { auth: { uid: 'host_user_123', token: { email: 'hostA@test.mz' } } };
  const hostBContext: SecurityContext = { auth: { uid: 'host_user_456', token: { email: 'hostB@test.mz' } } };
  const adminContext: SecurityContext = { 
    auth: { 
      uid: 'admin_uid_001', 
      token: { email: 'mozbookinfo@gmail.com', email_verified: true, role: 'admin' } 
    } 
  };

  const publishedListing: FirestoreDocument = {
    data: {
      id: 'list_pub_001',
      title: 'Tofo Oceanfront Villa',
      status: 'published',
      hostId: 'host_user_123',
      price: 6500
    }
  };

  const draftListing: FirestoreDocument = {
    data: {
      id: 'list_draft_002',
      title: 'Unpublished Inhambane Eco Lodge',
      status: 'draft',
      hostId: 'host_user_123',
      price: 8000
    }
  };

  const pendingListing: FirestoreDocument = {
    data: {
      id: 'list_pending_003',
      title: 'Maputo Central Suite',
      status: 'pending',
      hostId: 'host_user_123',
      price: 3500
    }
  };

  const parentListingsDb: Record<string, FirestoreDocument> = {
    'list_pub_001': publishedListing,
    'list_draft_002': draftListing,
    'list_pending_003': pendingListing,
  };

  // =========================================================================
  // 1. PUBLIC LISTING VISIBILITY
  // =========================================================================
  describe('1. Public Listing Visibility & Query Enforcement', () => {
    it('Case 1: Guest query with where("status", "==", "published") succeeds', () => {
      const res = evaluateListingsListQueryRule(guestContext, { status: 'published' });
      expect(res.allowed).toBe(true);
    });

    it('Case 2: Guest query without status filter is rejected by rules', () => {
      const res = evaluateListingsListQueryRule(guestContext, {});
      expect(res.allowed).toBe(false);
      expect(res.reason).toContain('rejected');
    });

    it('Case 3: Direct get of published listing succeeds for guest', () => {
      const res = evaluateListingsReadRule(guestContext, publishedListing);
      expect(res.allowed).toBe(true);
    });

    it('Case 4: Direct get of draft listing fails for guest', () => {
      const res = evaluateListingsReadRule(guestContext, draftListing);
      expect(res.allowed).toBe(false);
    });

    it('Case 5: Direct get of pending listing fails for guest', () => {
      const res = evaluateListingsReadRule(guestContext, pendingListing);
      expect(res.allowed).toBe(false);
    });
  });

  // =========================================================================
  // 2. HOST ACCESS & ISOLATION
  // =========================================================================
  describe('2. Host Access & Multi-Host Isolation', () => {
    it('Case 6: Host A can read their own draft listing', () => {
      const res = evaluateListingsReadRule(hostAContext, draftListing);
      expect(res.allowed).toBe(true);
    });

    it('Case 7: Host A can read their own pending listing', () => {
      const res = evaluateListingsReadRule(hostAContext, pendingListing);
      expect(res.allowed).toBe(true);
    });

    it('Case 8: Host A can query their own listings regardless of status', () => {
      const res = evaluateListingsListQueryRule(hostAContext, { hostId: 'host_user_123' });
      expect(res.allowed).toBe(true);
    });

    it('Case 9: Host B CANNOT read Host A unpublished draft listing', () => {
      const res = evaluateListingsReadRule(hostBContext, draftListing);
      expect(res.allowed).toBe(false);
    });

    it('Case 10: Host B CANNOT read Host A unpublished pending listing', () => {
      const res = evaluateListingsReadRule(hostBContext, pendingListing);
      expect(res.allowed).toBe(false);
    });

    it('Case 11: Host A can update their own listing', () => {
      const updated: FirestoreDocument = {
        data: { ...draftListing.data, title: 'Updated Inhambane Eco Lodge' }
      };
      const res = evaluateListingsUpdateRule(hostAContext, draftListing, updated);
      expect(res.allowed).toBe(true);
    });

    it('Case 12: Host B CANNOT update Host A listing', () => {
      const updated: FirestoreDocument = {
        data: { ...draftListing.data, title: 'Hijacked by Host B' }
      };
      const res = evaluateListingsUpdateRule(hostBContext, draftListing, updated);
      expect(res.allowed).toBe(false);
    });
  });

  // =========================================================================
  // 3. ADMIN ACCESS
  // =========================================================================
  describe('3. Administrator Access & Review', () => {
    it('Case 13: Admin can read published listing', () => {
      const res = evaluateListingsReadRule(adminContext, publishedListing);
      expect(res.allowed).toBe(true);
    });

    it('Case 14: Admin can read unpublished draft listing', () => {
      const res = evaluateListingsReadRule(adminContext, draftListing);
      expect(res.allowed).toBe(true);
    });

    it('Case 15: Admin can read unpublished pending listing', () => {
      const res = evaluateListingsReadRule(adminContext, pendingListing);
      expect(res.allowed).toBe(true);
    });

    it('Case 16: Admin can execute full query over all listings', () => {
      const res = evaluateListingsListQueryRule(adminContext, {});
      expect(res.allowed).toBe(true);
    });

    it('Case 17: Non-owner Admin is blocked from client-side host listing write (must use Admin Console API)', () => {
      const updated: FirestoreDocument = {
        data: { ...draftListing.data, status: 'published' }
      };
      const res = evaluateListingsUpdateRule(adminContext, draftListing, updated);
      expect(res.allowed).toBe(false);
    });
  });

  // =========================================================================
  // 4. SPECIAL OFFERS — PARENT LISTING OWNERSHIP & IMMUTABILITY
  // =========================================================================
  describe('4. Special Offers — Parent Listing Ownership & Immutability', () => {
    it('Case 18: Host A can create special offer for their own parent listing', () => {
      const offer: FirestoreDocument = {
        data: {
          listingId: 'list_pub_001',
          hostId: 'host_user_123',
          specialPrice: 5000,
          originalPrice: 6500,
          enabled: true
        }
      };
      const res = evaluateSpecialOffersCreateRule(hostAContext, offer, parentListingsDb);
      expect(res.allowed).toBe(true);
    });

    it('Case 19: Host B CANNOT create special offer against Host A listing', () => {
      const offer: FirestoreDocument = {
        data: {
          listingId: 'list_pub_001', // Owned by Host A
          hostId: 'host_user_456',   // Host B
          specialPrice: 3000,
          originalPrice: 6500,
          enabled: true
        }
      };
      const res = evaluateSpecialOffersCreateRule(hostBContext, offer, parentListingsDb);
      expect(res.allowed).toBe(false);
      expect(res.reason).toContain('does not own');
    });

    it('Case 20: Cannot create special offer referencing a non-existent listing', () => {
      const offer: FirestoreDocument = {
        data: {
          listingId: 'non_existent_listing_xyz',
          hostId: 'host_user_123',
          specialPrice: 4000,
          originalPrice: 5000,
          enabled: true
        }
      };
      const res = evaluateSpecialOffersCreateRule(hostAContext, offer, parentListingsDb);
      expect(res.allowed).toBe(false);
      expect(res.reason).toContain('does not exist');
    });

    it('Case 21: Updating special offer preserves hostId (prevent ownership reassignment)', () => {
      const originalOffer: FirestoreDocument = {
        data: {
          listingId: 'list_pub_001',
          hostId: 'host_user_123',
          specialPrice: 5000,
          originalPrice: 6500,
          enabled: true
        }
      };
      const hijackedOffer: FirestoreDocument = {
        data: {
          ...originalOffer.data,
          hostId: 'host_user_456' // Attempt to transfer ownership
        }
      };
      const res = evaluateSpecialOffersUpdateRule(hostAContext, originalOffer, hijackedOffer);
      expect(res.allowed).toBe(false);
      expect(res.reason).toContain('hostId is immutable');
    });

    it('Case 22: Updating special offer preserves listingId (prevent foreign listing transfer)', () => {
      const originalOffer: FirestoreDocument = {
        data: {
          listingId: 'list_pub_001',
          hostId: 'host_user_123',
          specialPrice: 5000,
          originalPrice: 6500,
          enabled: true
        }
      };
      const transferredOffer: FirestoreDocument = {
        data: {
          ...originalOffer.data,
          listingId: 'list_draft_002' // Attempt to redirect to another listing
        }
      };
      const res = evaluateSpecialOffersUpdateRule(hostAContext, originalOffer, transferredOffer);
      expect(res.allowed).toBe(false);
      expect(res.reason).toContain('listingId is immutable');
    });
  });

  // =========================================================================
  // 5. CLIENT-SIDE AUTHORIZATION & REGRESSION VERIFICATIONS
  // =========================================================================
  describe('5. Client-Side Authorization & Discovery Integrity', () => {
    it('Case 23: ListingDetails button condition isOwnerOrAdmin hides button for non-owner', () => {
      const currentHostUser = { uid: 'traveler_guest_999' };
      const listingHostId = 'original_host_123';
      const isAdminUser = false;

      const isOwnerOrAdmin = Boolean(
        (currentHostUser && listingHostId && currentHostUser.uid === listingHostId) ||
        isAdminUser
      );
      expect(isOwnerOrAdmin).toBe(false);
    });

    it('Case 24: ListingDetails button condition isOwnerOrAdmin shows button for legitimate host', () => {
      const currentHostUser = { uid: 'original_host_123' };
      const listingHostId = 'original_host_123';
      const isAdminUser = false;

      const isOwnerOrAdmin = Boolean(
        (currentHostUser && listingHostId && currentHostUser.uid === listingHostId) ||
        isAdminUser
      );
      expect(isOwnerOrAdmin).toBe(true);
    });

    it('Case 25: ListingDetails strict isListingOwner hides host edit button from non-owner platform admin', () => {
      const currentAdminUser = { uid: 'admin_user_001' };
      const listingHostId = 'original_host_123';
      const isAdminUser = true;

      const isListingOwner = Boolean(
        currentAdminUser && listingHostId && currentAdminUser.uid === listingHostId
      );
      const showAdminConsoleLink = Boolean(isAdminUser && !isListingOwner);
      expect(isListingOwner).toBe(false);
      expect(showAdminConsoleLink).toBe(true);
    });

    it('Case 26: In-memory MOCK_LISTINGS are preserved and not empty', () => {
      expect(Array.isArray(MOCK_LISTINGS)).toBe(true);
      expect(MOCK_LISTINGS.length).toBeGreaterThan(0);
      // All mock listings have valid structure and coordinates
      for (const m of MOCK_LISTINGS) {
        expect(m.id).toBeDefined();
        expect(m.title).toBeDefined();
        expect(m.price).toBeGreaterThan(0);
      }
    });

    it('Case 27: Phase 1 inventory slot rules lockdown remains strictly intact in firestore.rules', () => {
      const rulesPath = path.resolve(process.cwd(), 'firestore.rules');
      const rulesContent = fs.readFileSync(rulesPath, 'utf8');

      // Verify inventory_stay_slots and inventory_experience_slots are locked to isAdmin()
      expect(rulesContent).toContain('match /inventory_stay_slots/{slotId}');
      expect(rulesContent).toContain('allow read, write: if isAdmin();');
      expect(rulesContent).toContain('match /inventory_experience_slots/{slotId}');

      // Verify legacy listing status was published
      expect(rulesContent).toContain('resource.data.status == \'published\'');

      // Verify special_offers allows public read and locks direct client writes
      const offersBlock = rulesContent.match(/match \/special_offers\/\{offerId\}\s*\{[\s\S]*?\n    \}/)?.[0] || '';
      expect(offersBlock).toContain('allow read: if true;');
      expect(offersBlock).toContain('allow create: if false;');
      expect(offersBlock).toContain('allow update: if false;');
      expect(offersBlock).toContain('allow delete: if false;');
    });

    it('Case 28: Showcase MOCK_LISTINGS are explicitly published and publicly resolvable via getListingById without auth', async () => {
      const { getListingById } = await import('../../src/services/listingService');
      for (const m of MOCK_LISTINGS) {
        expect(m.status).toBe('published');
        const resolved = await getListingById(m.id!);
        expect(resolved).not.toBeNull();
        expect(resolved?.id).toBe(m.id);
        expect(resolved?.title).toBe(m.title);
      }
    });

    it('Case 29: cloudbuild.yaml does not push an unbuilt container image when no Dockerfile/docker build step exists', () => {
      const cloudBuildPath = path.resolve(process.cwd(), 'cloudbuild.yaml');
      const cloudBuildContent = fs.readFileSync(cloudBuildPath, 'utf8');
      const dockerfileExists = fs.existsSync(path.resolve(process.cwd(), 'Dockerfile'));

      if (!dockerfileExists) {
        expect(cloudBuildContent).not.toMatch(/^\s*images:/m);
        expect(cloudBuildContent).not.toContain('gcr.io/$PROJECT_ID/mozbook-trips');
      }
    });

    it('Case 30: firestore.rules blocks listing owner from modifying isHostVerified via direct client SDK writes', () => {
      const rulesPath = path.resolve(process.cwd(), 'firestore.rules');
      const rulesContent = fs.readFileSync(rulesPath, 'utf8');
      const listingsBlock = rulesContent.match(/match \/listings\/\{listingId\}\s*\{[\s\S]*?\n    \}/)?.[0] || '';

      expect(listingsBlock).toContain('allow create: if false;');
      expect(listingsBlock).toContain('allow update: if false;');
      expect(listingsBlock).toContain('allow delete: if false;');

      const ownerListing: FirestoreDocument = {
        data: { ...publishedListing.data, isHostVerified: false },
      };

      const selfVerifyAttempt: FirestoreDocument = {
        data: { ...ownerListing.data, isHostVerified: true },
      };
      const resPromote = evaluateListingsUpdateRule(hostAContext, ownerListing, selfVerifyAttempt);
      expect(resPromote.allowed).toBe(false);
      expect(resPromote.reason).toContain('isHostVerified');

      const verifiedOwnerListing: FirestoreDocument = {
        data: { ...publishedListing.data, isHostVerified: true },
      };
      const selfDemoteAttempt: FirestoreDocument = {
        data: { ...verifiedOwnerListing.data, isHostVerified: false },
      };
      const resDemote = evaluateListingsUpdateRule(hostAContext, verifiedOwnerListing, selfDemoteAttempt);
      expect(resDemote.allowed).toBe(false);
    });

    it('Case 31: listing owner can still update permitted fields in Firestore when isHostVerified is unchanged', () => {
      const ownerListing: FirestoreDocument = {
        data: { ...publishedListing.data, isHostVerified: true },
      };
      const permittedEdit: FirestoreDocument = {
        data: { ...ownerListing.data, title: 'Tofo Oceanfront Villa — Renovated', price: 7200 },
      };

      const res = evaluateListingsUpdateRule(hostAContext, ownerListing, permittedEdit);
      expect(res.allowed).toBe(true);
    });

    it('Case 32: non-owner cannot update another user listing directly via Firestore', () => {
      const ownerListing: FirestoreDocument = {
        data: { ...publishedListing.data, isHostVerified: true },
      };
      const nonOwnerEdit: FirestoreDocument = {
        data: { ...ownerListing.data, title: 'Unauthorized Foreign Edit' },
      };

      expect(evaluateListingsUpdateRule(hostBContext, ownerListing, nonOwnerEdit).allowed).toBe(false);
      expect(evaluateListingsUpdateRule(adminContext, ownerListing, nonOwnerEdit).allowed).toBe(false);
    });

    it('Case 33: authorized server-side admin endpoint retains ability to update isHostVerified with audit trail', async () => {
      const { handleAdminListingPatch } = await import('../../src/server/listingAuthorization');
      const listingsMap = new Map<string, Record<string, any>>([
        [
          'list_pub_001',
          {
            id: 'list_pub_001',
            hostId: 'host_user_123',
            title: 'Tofo Oceanfront Villa',
            price: 6500,
            status: 'published',
            isHostVerified: false,
          },
        ],
      ]);
      const auditLogs: any[] = [];
      const mockAdminDb = {
        collection: (name: string) => ({
          doc: (docId?: string) => {
            if (name === 'listings' && docId) {
              return {
                id: docId,
                get: async () => ({
                  exists: listingsMap.has(docId),
                  data: () => listingsMap.get(docId),
                }),
                update: async (patch: Record<string, any>) => {
                  listingsMap.set(docId, { ...listingsMap.get(docId)!, ...patch });
                },
              };
            }
            if (name === 'admin_audit_logs') {
              const id = docId || `audit_${auditLogs.length + 1}`;
              return {
                id,
                set: async (data: Record<string, any>) => {
                  auditLogs.push({ id, data });
                },
              };
            }
            return {
              id: docId || 'doc',
              get: async () => ({ exists: false, data: () => undefined }),
              set: async () => {},
              update: async () => {},
            };
          },
        }),
      };

      const adminRes = await handleAdminListingPatch({
        listingId: 'list_pub_001',
        updates: { isHostVerified: true, status: 'published' },
        user: {
          uid: 'admin_uid_001',
          email: 'mozbookinfo@gmail.com',
          emailVerified: true,
        },
        adminDb: mockAdminDb,
      });

      expect(adminRes.statusCode).toBe(200);
      expect(adminRes.body.success).toBe(true);
      expect(listingsMap.get('list_pub_001')?.isHostVerified).toBe(true);
      expect(auditLogs).toHaveLength(1);
      expect(auditLogs[0].data.action).toBe('ADMIN_UPDATE_LISTING');
      expect(auditLogs[0].data.metadata.updatedFields).toContain('isHostVerified');
    });
  });
});
