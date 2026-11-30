import { describe, it, expect, vi, beforeEach } from 'vitest';
import fs from 'fs';
import path from 'path';
import { MOCK_LISTINGS, SHOWCASE_LISTING_IDS, isShowcaseListingId } from '../../src/data/mockListings';
import { getListingById } from '../../src/services/listingService';
import { createStayBooking } from '../../src/services/bookingService';
import * as paymentService from '../../src/server/paymentService';
import * as paysuiteClient from '../../src/server/paysuiteClient';
import {
  reserveStayInventory,
  reserveStayInventoryInMemory,
  reserveExperienceInventory,
  checkAndSetInventoryAllocation,
  memoryStaySlots,
  memoryExperienceSlots,
  memoryBookings,
  InventoryError
} from '../../src/server/inventoryService';

describe('Showcase Property Booking, Inventory & Payment Protection', () => {
  beforeEach(() => {
    memoryStaySlots.clear();
    memoryExperienceSlots.clear();
    memoryBookings.clear();
    vi.restoreAllMocks();
  });

  it('1. Keeps all six showcase listings publicly viewable via getListingById without auth', async () => {
    expect(SHOWCASE_LISTING_IDS).toEqual(['mock-1', 'mock-2', 'mock-3', 'mock-4', 'mock-5', 'mock-6']);
    expect(MOCK_LISTINGS).toHaveLength(6);

    for (const id of SHOWCASE_LISTING_IDS) {
      expect(isShowcaseListingId(id)).toBe(true);
      const listing = await getListingById(id);
      expect(listing).not.toBeNull();
      expect(listing?.id).toBe(id);
      expect(listing?.status).toBe('published');
      expect(listing?.images?.length).toBeGreaterThan(0);
      expect(listing?.description?.length).toBeGreaterThan(0);
      expect(listing?.maxGuests).toBeGreaterThan(0);
    }
  });

  it('2. Rejects all six showcase listings in Firestore reservation path BEFORE any Firestore access or inventory seed', async () => {
    const dbSpy = vi.spyOn(paymentService, 'getPrivilegedFirestore');

    for (const id of SHOWCASE_LISTING_IDS) {
      await expect(
        reserveStayInventory({
          listingId: id,
          listingTitle: 'Showcase Villa',
          hostId: `mock-host-${id.split('-')[1]}`,
          startDate: '2026-12-10',
          endDate: '2026-12-13',
          nights: 3,
          adults: 2,
          children: 0,
          totalGuests: 2,
          customerUserId: 'user_test_123',
          customerName: 'Test Traveler',
          customerEmail: 'traveler@example.com',
          customerPhone: '+258841234567',
          totalAmount: 6000
        })
      ).rejects.toThrowError(InventoryError);

      try {
        await reserveStayInventory({
          listingId: id,
          listingTitle: 'Showcase Villa',
          hostId: 'mock-host-1',
          startDate: '2026-12-10',
          endDate: '2026-12-13',
          nights: 3,
          adults: 2,
          children: 0,
          totalGuests: 2,
          customerUserId: 'user_test_123',
          customerName: 'Test Traveler',
          customerEmail: 'traveler@example.com',
          customerPhone: '+258841234567',
          totalAmount: 6000
        });
      } catch (err: any) {
        expect(err).toBeInstanceOf(InventoryError);
        expect(err.statusCode).toBe(400);
        expect(err.message).toContain('Showcase Property');
      }
    }

    // Critical: Firestore Admin was NEVER touched — zero slot reads, seeds, holds, or booking writes
    expect(dbSpy).not.toHaveBeenCalled();
    expect(memoryStaySlots.size).toBe(0);
    expect(memoryBookings.size).toBe(0);
  });

  it('3. Rejects all six showcase listings in the in-memory reservation path with zero slot or booking writes', () => {
    for (const id of SHOWCASE_LISTING_IDS) {
      expect(() =>
        reserveStayInventoryInMemory(
          {
            listingId: id,
            listingTitle: 'Showcase Villa',
            hostId: 'mock-host-1',
            startDate: '2026-12-10',
            endDate: '2026-12-12',
            nights: 2,
            adults: 2,
            children: 0,
            totalGuests: 2,
            customerUserId: 'user_test_123',
            customerName: 'Test Traveler',
            customerEmail: 'traveler@example.com',
            customerPhone: '+258841234567',
            totalAmount: 4000,
            status: 'published'
          },
          ['2026-12-10', '2026-12-11'],
          `bk_${id}`,
          `MB-STAY-${id}`,
          Date.now(),
          new Date().toISOString(),
          new Date(Date.now() + 15 * 60 * 1000).toISOString()
        )
      ).toThrowError(InventoryError);
    }

    expect(memoryStaySlots.size).toBe(0);
    expect(memoryBookings.size).toBe(0);
  });

  it('4. Rejects showcase IDs on alternative inventory, allocation, and client booking entry points', async () => {
    const dbSpy = vi.spyOn(paymentService, 'getPrivilegedFirestore');
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    for (const id of SHOWCASE_LISTING_IDS) {
      await expect(
        reserveExperienceInventory({
          activityId: id,
          activityTitle: 'Showcase Attempt',
          activityType: 'activity',
          hostId: 'mock-host-1',
          date: '2026-12-10',
          totalGuests: 2,
          customerUserId: 'user_test_123',
          customerName: 'Test Traveler',
          customerEmail: 'traveler@example.com',
          customerPhone: '+258841234567',
          totalMzn: 2000
        })
      ).rejects.toThrowError(/Showcase Property/);

      await expect(
        checkAndSetInventoryAllocation({
          itemId: id,
          itemType: 'accommodation',
          totalCapacity: 5,
          mozbookCapacity: 3,
          blockedDates: [],
          operatorUser: { uid: 'mock-host-1' }
        })
      ).rejects.toThrowError(/Showcase Property/);

      await expect(
        createStayBooking({
          listingId: id,
          listingTitle: 'Showcase Villa',
          listingCity: 'Tofo',
          listingLocation: 'Praia do Tofo',
          listingImage: 'https://example.com/photo.jpg',
          hostId: 'mock-host-1',
          userId: 'user_test_123',
          customerName: 'Test Traveler',
          customerEmail: 'traveler@example.com',
          customerPhone: '+258841234567',
          startDate: '2026-12-10',
          endDate: '2026-12-12',
          checkInDate: '2026-12-10',
          checkOutDate: '2026-12-12',
          nights: 2,
          nightlyRate: 2000,
          adults: 2,
          children: 0,
          totalGuests: 2,
          cleaningFee: 1200,
          serviceFee: 850,
          totalAmount: 6050,
          currency: 'MZN'
        })
      ).rejects.toThrowError(/Showcase Property/);
    }

    expect(dbSpy).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(memoryExperienceSlots.size).toBe(0);
    expect(memoryBookings.size).toBe(0);
  });

  it('5. Blocks payment initiation for showcase IDs and bookings linked to showcase listings', async () => {
    const paysuiteSpy = vi.spyOn(paysuiteClient, 'requestPaySuitePayment');

    // A. Direct showcase bookingId
    for (const id of SHOWCASE_LISTING_IDS) {
      await expect(
        paymentService.createPaymentIntent({
          bookingId: id,
          bookingCategory: 'stay',
          paymentMethod: 'mpesa',
          authenticatedUser: { uid: 'user_test_123', email: 'traveler@example.com' }
        })
      ).rejects.toThrowError(/Showcase Property — Payments Unavailable/);
    }

    // B. Booking document retrieved from Firestore referencing a showcase listingId
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        fields: {
          listingId: { stringValue: 'mock-1' },
          userId: { stringValue: 'user_test_123' },
          totalAmount: { integerValue: '4000' },
          currency: { stringValue: 'MZN' },
          status: { stringValue: 'pending' },
          paymentStatus: { stringValue: 'unpaid' }
        }
      })
    } as any);

    await expect(
      paymentService.createPaymentIntent({
        bookingId: 'bk_forged_mock_ref',
        bookingCategory: 'stay',
        paymentMethod: 'mpesa',
        authenticatedUser: {
          uid: 'user_test_123',
          email: 'traveler@example.com',
          idToken: 'fake_bearer_for_mock_rest_test'
        }
      })
    ).rejects.toThrowError(/Showcase Property — Payments Unavailable/);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(paysuiteSpy).not.toHaveBeenCalled();
  });

  it('6. Preserves reservation eligibility for genuine published properties', async () => {
    const genuineId = 'q3SthSJZpYe50tAi2PFh';
    expect(isShowcaseListingId(genuineId)).toBe(false);
    expect(isShowcaseListingId('mock-7')).toBe(false);
    expect(isShowcaseListingId('real-listing-mock-1')).toBe(false);

    // Genuine published property succeeds in in-memory OCC reservation path
    const booking = reserveStayInventoryInMemory(
      {
        listingId: genuineId,
        listingTitle: 'Spanish Villa Belo Horizonte',
        hostId: 'real_host_uid_123',
        startDate: '2026-12-10',
        endDate: '2026-12-12',
        nights: 2,
        adults: 2,
        children: 0,
        totalGuests: 2,
        customerUserId: 'real_guest_uid_456',
        customerName: 'Genuine Traveler',
        customerEmail: 'guest@example.com',
        customerPhone: '+258841234567',
        totalAmount: 10000,
        status: 'published'
      },
      ['2026-12-10', '2026-12-11'],
      'bk_stay_genuine_001',
      'MB-STAY-123456',
      Date.now(),
      new Date().toISOString(),
      new Date(Date.now() + 15 * 60 * 1000).toISOString()
    );

    expect(booking).toBeDefined();
    expect(booking.listingId).toBe(genuineId);
    expect(booking.status).toBe('pending');
    expect(memoryBookings.has('bk_stay_genuine_001')).toBe(true);
    expect(memoryStaySlots.size).toBe(2);

    // Firestore path attempts to reach Firestore (not blocked by showcase guard)
    const dbSpy = vi.spyOn(paymentService, 'getPrivilegedFirestore');
    await expect(
      reserveStayInventory({
        listingId: genuineId,
        listingTitle: 'Spanish Villa Belo Horizonte',
        hostId: 'real_host_uid_123',
        startDate: '2026-12-10',
        endDate: '2026-12-12',
        nights: 2,
        adults: 2,
        children: 0,
        totalGuests: 2,
        customerUserId: 'real_guest_uid_456',
        customerName: 'Genuine Traveler',
        customerEmail: 'guest@example.com',
        customerPhone: '+258841234567',
        totalAmount: 10000
      })
    ).rejects.toThrowError(/Persistent reservation failed|not found|PERMISSION_DENIED/);
    expect(dbSpy).toHaveBeenCalled();
  });

  it('7. Verifies ListingDetails.tsx and server.ts enforce showcase UI & API guards', () => {
    const listingDetailsSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/pages/ListingDetails.tsx'),
      'utf8'
    );
    const serverSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'server.ts'),
      'utf8'
    );

    expect(listingDetailsSrc).toContain('isShowcaseListingId(listing.id)');
    expect(listingDetailsSrc).toContain('Showcase Property — Reservations Unavailable');
    expect(listingDetailsSrc).toContain('if (isShowcaseListing)');
    expect(listingDetailsSrc).toContain('!isShowcaseListing && createdBooking');

    expect(serverSrc).toContain('isShowcaseListingId(data.listingId) || isShowcaseListingId(data.activityId)');
    expect(serverSrc).toContain('isShowcaseListingId(bookingId)');
  });

  it('8. Enforces showcase booking rejection in firestore.rules across bookings, activity_bookings, travel_group_bookings, and payments', () => {
    const rulesSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'firestore.rules'),
      'utf8'
    );

    // Helper functions exist and include all 6 showcase IDs
    expect(rulesSrc).toContain('function isShowcaseListingId(id)');
    expect(rulesSrc).toContain("['mock-1', 'mock-2', 'mock-3', 'mock-4', 'mock-5', 'mock-6']");
    expect(rulesSrc).toContain('function hasNoShowcaseReference(data)');

    // Applied to bookings, activity_bookings, payments, and travel_group_bookings
    expect(rulesSrc).toContain('!isShowcaseListingId(data.listingId)');
    expect(rulesSrc).toContain('!isShowcaseListingId(bookingId)');
    expect(rulesSrc).toContain('!isShowcaseListingId(request.resource.data.activityId)');
    expect(rulesSrc).toContain('hasNoShowcaseReference(request.resource.data)');

    // Listing visibility remains public for published listings and collections remain non-public
    expect(rulesSrc).toContain("allow read: if (resource.data.status == 'published') ||");
    expect(rulesSrc).toContain('allow create: if isAuthenticated() &&');
  });

  it('9. Evaluates Firestore booking rule semantics for showcase rejection, genuine bookings, updates/cancellations, and unauth denial', () => {
    type AuthCtx = { uid: string; email?: string; emailVerified?: boolean; isAdmin?: boolean } | null;

    const isShowcaseListingIdRule = (id: unknown): boolean => {
      if (typeof id !== 'string') return false;
      const list = ['mock-1', 'mock-2', 'mock-3', 'mock-4', 'mock-5', 'mock-6'];
      return list.includes(id) || list.includes(id.trim().toLowerCase());
    };

    const hasNoShowcaseReferenceRule = (data: Record<string, any>): boolean => {
      return (
        (!('listingId' in data) || !isShowcaseListingIdRule(data.listingId)) &&
        (!('activityId' in data) || !isShowcaseListingIdRule(data.activityId)) &&
        (!('bookingId' in data) || !isShowcaseListingIdRule(data.bookingId)) &&
        (!('itemId' in data) || !isShowcaseListingIdRule(data.itemId)) &&
        (!('accommodationId' in data) || !isShowcaseListingIdRule(data.accommodationId))
      );
    };

    const isValidBookingRule = (auth: AuthCtx, data: Record<string, any>): boolean => {
      if (!auth) return false;
      const hasRequired = ['listingId', 'userId', 'startDate', 'endDate', 'totalAmount'].every((k) => k in data);
      return (
        hasRequired &&
        typeof data.listingId === 'string' &&
        !isShowcaseListingIdRule(data.listingId) &&
        hasNoShowcaseReferenceRule(data) &&
        data.userId === auth.uid &&
        typeof data.totalAmount === 'number' &&
        data.totalAmount > 0 &&
        (!('paymentStatus' in data) || ['unpaid', 'pending'].includes(data.paymentStatus)) &&
        (!('fulfillmentStatus' in data) || ['unfulfilled'].includes(data.fulfillmentStatus)) &&
        (!('status' in data) || ['pending'].includes(data.status))
      );
    };

    const canCreateBooking = (auth: AuthCtx, bookingId: string, data: Record<string, any>): boolean => {
      return Boolean(auth) && !isShowcaseListingIdRule(bookingId) && isValidBookingRule(auth, data);
    };

    const canUpdateBooking = (
      auth: AuthCtx,
      existing: Record<string, any>,
      next: Record<string, any>
    ): boolean => {
      if (!auth) return false;
      if (auth.isAdmin) return true;
      return (
        existing.userId === auth.uid &&
        isValidBookingRule(auth, next) &&
        next.paymentStatus === existing.paymentStatus &&
        (!('fulfillmentStatus' in next) || next.fulfillmentStatus === existing.fulfillmentStatus)
      );
    };

    const canCreateActivityBooking = (bookingId: string, data: Record<string, any>): boolean => {
      const hasRequired = ['activityId', 'activityTitle', 'customerName', 'customerPhone', 'date', 'totalMzn'].every(
        (k) => k in data
      );
      return (
        !isShowcaseListingIdRule(bookingId) &&
        hasRequired &&
        typeof data.activityId === 'string' &&
        !isShowcaseListingIdRule(data.activityId) &&
        hasNoShowcaseReferenceRule(data) &&
        typeof data.totalMzn === 'number' &&
        data.totalMzn > 0 &&
        (!('status' in data) || data.status === 'pending') &&
        (!('paymentStatus' in data) || ['unpaid', 'pending'].includes(data.paymentStatus)) &&
        (!('fulfillmentStatus' in data) || data.fulfillmentStatus === 'unfulfilled')
      );
    };

    const canUpdateActivityBooking = (
      auth: AuthCtx,
      existing: Record<string, any>,
      next: Record<string, any>
    ): boolean => {
      if (!auth) return false;
      if (auth.isAdmin) return true;
      if (!hasNoShowcaseReferenceRule(next)) return false;
      const isCustomer =
        existing.userId === auth.uid ||
        (Boolean(auth.email) && existing.customerEmail === auth.email);
      const customerAllowed =
        isCustomer &&
        next.paymentStatus === existing.paymentStatus &&
        next.fulfillmentStatus === existing.fulfillmentStatus &&
        ['pending', 'cancelled'].includes(next.status);
      const hostAllowed =
        existing.hostId === auth.uid &&
        next.paymentStatus === existing.paymentStatus &&
        ['confirmed', 'completed', 'cancelled'].includes(next.status);
      return customerAllowed || hostAllowed;
    };

    const canCreateGroupBookingLink = (auth: AuthCtx, linkId: string, data: Record<string, any>): boolean => {
      return Boolean(auth) && !isShowcaseListingIdRule(linkId) && hasNoShowcaseReferenceRule(data);
    };

    const guestAuth: AuthCtx = { uid: 'guest_uid_1', email: 'guest@example.com' };
    const hostAuth: AuthCtx = { uid: 'host_uid_1', email: 'host@example.com' };
    const adminAuth: AuthCtx = { uid: 'admin_uid_1', email: 'mozbookinfo@gmail.com', emailVerified: true, isAdmin: true };

    // 1. All 6 showcase IDs rejected even for authenticated users across all booking paths
    for (const id of SHOWCASE_LISTING_IDS) {
      expect(
        canCreateBooking(guestAuth, `bk_${id}`, {
          listingId: id,
          userId: 'guest_uid_1',
          startDate: '2026-12-10',
          endDate: '2026-12-12',
          totalAmount: 5000,
          status: 'pending',
          paymentStatus: 'unpaid',
          fulfillmentStatus: 'unfulfilled'
        })
      ).toBe(false);

      // Whitespace/case variation also rejected
      expect(
        canCreateBooking(guestAuth, 'bk_variant', {
          listingId: ` ${id.toUpperCase()} `,
          userId: 'guest_uid_1',
          startDate: '2026-12-10',
          endDate: '2026-12-12',
          totalAmount: 5000
        })
      ).toBe(false);

      // Direct document ID matching showcase ID also rejected
      expect(
        canCreateBooking(guestAuth, id, {
          listingId: 'q3SthSJZpYe50tAi2PFh',
          userId: 'guest_uid_1',
          startDate: '2026-12-10',
          endDate: '2026-12-12',
          totalAmount: 5000
        })
      ).toBe(false);

      // activity_bookings rejected
      expect(
        canCreateActivityBooking(`ab_${id}`, {
          activityId: id,
          activityTitle: 'Showcase',
          customerName: 'Guest',
          customerPhone: '+258840000000',
          date: '2026-12-10',
          totalMzn: 2500
        })
      ).toBe(false);

      // travel_group_bookings rejected
      expect(
        canCreateGroupBookingLink(guestAuth, `grp_link_${id}`, {
          groupId: 'grp_1',
          bookingId: id
        })
      ).toBe(false);
    }

    // 2. Unauthenticated booking creation remains strictly prohibited
    expect(
      canCreateBooking(null, 'bk_real_001', {
        listingId: 'q3SthSJZpYe50tAi2PFh',
        userId: 'guest_uid_1',
        startDate: '2026-12-10',
        endDate: '2026-12-12',
        totalAmount: 8000,
        status: 'pending',
        paymentStatus: 'unpaid',
        fulfillmentStatus: 'unfulfilled'
      })
    ).toBe(false);

    // 3. Genuine published property booking creation remains permitted for authenticated user
    const genuineBooking = {
      listingId: 'q3SthSJZpYe50tAi2PFh',
      userId: 'guest_uid_1',
      startDate: '2026-12-10',
      endDate: '2026-12-12',
      totalAmount: 8000,
      status: 'pending',
      paymentStatus: 'unpaid',
      fulfillmentStatus: 'unfulfilled'
    };
    expect(canCreateBooking(guestAuth, 'bk_real_001', genuineBooking)).toBe(true);
    expect(
      canCreateGroupBookingLink(guestAuth, 'grp_link_real_001', {
        groupId: 'grp_1',
        bookingId: 'bk_real_001'
      })
    ).toBe(true);

    // 4. Existing booking updates, cancellations, and admin workflows remain functional
    expect(
      canUpdateBooking(guestAuth, genuineBooking, { ...genuineBooking, endDate: '2026-12-13', totalAmount: 12000 })
    ).toBe(true);
    expect(
      canUpdateBooking(adminAuth, genuineBooking, { ...genuineBooking, status: 'cancelled', paymentStatus: 'refunded' })
    ).toBe(true);

    const genuineActivityBooking = {
      activityId: 'act_real_tofo_dive',
      userId: 'guest_uid_1',
      customerEmail: 'guest@example.com',
      hostId: 'host_uid_1',
      status: 'pending',
      paymentStatus: 'unpaid',
      fulfillmentStatus: 'unfulfilled'
    };
    expect(
      canUpdateActivityBooking(guestAuth, genuineActivityBooking, { ...genuineActivityBooking, status: 'cancelled' })
    ).toBe(true);
    expect(
      canUpdateActivityBooking(hostAuth, genuineActivityBooking, { ...genuineActivityBooking, status: 'confirmed' })
    ).toBe(true);
    expect(
      canUpdateActivityBooking(adminAuth, genuineActivityBooking, { ...genuineActivityBooking, status: 'cancelled', paymentStatus: 'refunded' })
    ).toBe(true);
  });
});
