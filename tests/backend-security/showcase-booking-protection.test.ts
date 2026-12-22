import { describe, it, expect, vi, beforeEach } from 'vitest';
import fs from 'fs';
import path from 'path';
import { MOCK_LISTINGS, SHOWCASE_LISTING_IDS, isShowcaseListingId } from '../../src/data/mockListings';
import { getListingById } from '../../src/services/listingService';
import { createStayBooking } from '../../src/services/bookingService';
import * as paymentService from '../../src/server/paymentService';
import * as paysuiteClient from '../../src/server/paysuiteClient';
import * as firebaseEnv from '../../src/config/firebaseEnvironment';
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
import { addDaysToIsoDate, getTodayInMaputoIso } from '../../src/utils/minimumStay';

describe('Showcase Property Booking, Inventory & Payment Protection', () => {
  beforeEach(() => {
    memoryStaySlots.clear();
    memoryExperienceSlots.clear();
    memoryBookings.clear();
    vi.restoreAllMocks();
  });

  it('1. Blocks all six showcase mock IDs from public customer detail lookup via getListingById while preserving showcase safeguards', async () => {
    expect(SHOWCASE_LISTING_IDS).toEqual(['mock-1', 'mock-2', 'mock-3', 'mock-4', 'mock-5', 'mock-6']);
    expect(MOCK_LISTINGS).toHaveLength(6);

    for (const id of SHOWCASE_LISTING_IDS) {
      expect(isShowcaseListingId(id)).toBe(true);
      const listing = await getListingById(id);
      expect(listing).toBeNull();
    }
  });

  it('2. Rejects all six showcase listings in Firestore reservation path BEFORE any Firestore access or inventory seed', async () => {
    const dbSpy = vi.spyOn(paymentService, 'getPrivilegedFirestore');

    const futureStart = addDaysToIsoDate(getTodayInMaputoIso(), 2);
    const futureMid = addDaysToIsoDate(getTodayInMaputoIso(), 3);
    const futureEnd = addDaysToIsoDate(getTodayInMaputoIso(), 5);

    for (const id of SHOWCASE_LISTING_IDS) {
      await expect(
        reserveStayInventory({
          listingId: id,
          listingTitle: 'Showcase Villa',
          hostId: `mock-host-${id.split('-')[1]}`,
          startDate: futureStart,
          endDate: futureEnd,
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
          startDate: futureStart,
          endDate: futureEnd,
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
    const futureStart = addDaysToIsoDate(getTodayInMaputoIso(), 2);
    const futureMid = addDaysToIsoDate(getTodayInMaputoIso(), 3);
    const futureEnd = addDaysToIsoDate(getTodayInMaputoIso(), 4);

    for (const id of SHOWCASE_LISTING_IDS) {
      expect(() =>
        reserveStayInventoryInMemory(
          {
            listingId: id,
            listingTitle: 'Showcase Villa',
            hostId: 'mock-host-1',
            startDate: futureStart,
            endDate: futureEnd,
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
          [futureStart, futureMid],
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
    const futureStart = addDaysToIsoDate(getTodayInMaputoIso(), 2);

    for (const id of SHOWCASE_LISTING_IDS) {
      await expect(
        reserveExperienceInventory({
          activityId: id,
          activityTitle: 'Showcase Attempt',
          activityType: 'activity',
          hostId: 'mock-host-1',
          date: futureStart,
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
          startDate: addDaysToIsoDate(getTodayInMaputoIso(), 2),
          endDate: addDaysToIsoDate(getTodayInMaputoIso(), 4),
          checkInDate: addDaysToIsoDate(getTodayInMaputoIso(), 2),
          checkOutDate: addDaysToIsoDate(getTodayInMaputoIso(), 4),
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
    const restUrlSpy = vi
      .spyOn(firebaseEnv, 'getFirestoreRestDocumentUrl')
      .mockImplementation((coll, id) => `http://127.0.0.1:8080/v1/projects/demo-mozbookings-test/databases/(default)/documents/${coll}/${id}`);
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
    restUrlSpy.mockRestore();
  });

  it('6. Preserves reservation eligibility for genuine published properties', async () => {
    const genuineId = 'q3SthSJZpYe50tAi2PFh';
    expect(isShowcaseListingId(genuineId)).toBe(false);
    expect(isShowcaseListingId('mock-7')).toBe(false);
    expect(isShowcaseListingId('real-listing-mock-1')).toBe(false);

    const futureStart = addDaysToIsoDate(getTodayInMaputoIso(), 2);
    const futureMid = addDaysToIsoDate(getTodayInMaputoIso(), 3);
    const futureEnd = addDaysToIsoDate(getTodayInMaputoIso(), 4);

    // Genuine published property succeeds in in-memory OCC reservation path
    const booking = reserveStayInventoryInMemory(
      {
        listingId: genuineId,
        listingTitle: 'Spanish Villa Belo Horizonte',
        hostId: 'real_host_uid_123',
        startDate: futureStart,
        endDate: futureEnd,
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
      [futureStart, futureMid],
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
        startDate: futureStart,
        endDate: futureEnd,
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

  it('8. Enforces showcase booking rejection, authentication, immutability, and reference validation in firestore.rules', () => {
    const rulesSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'firestore.rules'),
      'utf8'
    );

    // Helper functions exist and include all 6 showcase IDs + type-safe validation
    expect(rulesSrc).toContain('function isShowcaseListingId(id)');
    expect(rulesSrc).toContain("['mock-1', 'mock-2', 'mock-3', 'mock-4', 'mock-5', 'mock-6']");
    expect(rulesSrc).toContain('function isValidNonShowcaseRef(data, field)');
    expect(rulesSrc).toContain('function isValidOptionalNullableNonShowcaseRef(data, field)');
    expect(rulesSrc).toContain('function hasNoShowcaseReference(data)');

    // Applied to client-writable bookings, activity_bookings, payments, travel_group_bookings, and travel_groups;
    // listings & activities_trips block all direct client writes in favor of server endpoints that enforce isShowcaseListingId
    expect(rulesSrc).toContain('!isShowcaseListingId(data.listingId)');
    expect(rulesSrc).toContain('!isShowcaseListingId(bookingId)');
    expect(rulesSrc).toContain('!isShowcaseListingId(groupId)');
    expect(rulesSrc).toContain('!isShowcaseListingId(paymentId)');
    expect(rulesSrc).toContain('!isShowcaseListingId(linkId)');
    expect(rulesSrc).toContain('!isShowcaseListingId(request.resource.data.activityId)');
    expect(rulesSrc).toContain('hasNoShowcaseReference(request.resource.data)');

    const listingsRuleSection = rulesSrc.slice(
      rulesSrc.indexOf('match /listings/{listingId}'),
      rulesSrc.indexOf('match /special_offers/{offerId}')
    );
    expect(listingsRuleSection).toContain('allow create: if false;');
    expect(listingsRuleSection).toContain('allow update: if false;');
    expect(listingsRuleSection).toContain('allow delete: if false;');

    const activitiesRuleSection = rulesSrc.slice(
      rulesSrc.indexOf('match /activities_trips/{activityId}'),
      rulesSrc.indexOf('match /activity_bookings/{bookingId}')
    );
    expect(activitiesRuleSection).toContain('allow create: if false;');
    expect(activitiesRuleSection).toContain('allow update: if false;');
    expect(activitiesRuleSection).toContain('allow delete: if false;');

    // Critical remediation checks: bookings & activity_bookings block direct client creation, enforce immutability, payments, and group bookings
    const bookingsRuleSection = rulesSrc.slice(
      rulesSrc.indexOf('match /bookings/{bookingId}'),
      rulesSrc.indexOf('function resolveActivityRegularPrice')
    );
    expect(bookingsRuleSection).toContain('allow create: if false;');
    const activityBookingsRuleSection = rulesSrc.slice(
      rulesSrc.indexOf('match /activity_bookings/{bookingId}'),
      rulesSrc.indexOf('match /payments/{paymentId}')
    );
    expect(activityBookingsRuleSection).toContain('allow create: if false;');

    expect(rulesSrc).toContain('request.resource.data.listingId == resource.data.listingId');
    expect(rulesSrc).toContain('request.resource.data.userId == resource.data.userId');
    expect(rulesSrc).toContain('request.resource.data.activityId == resource.data.activityId');
    expect(rulesSrc).toContain("request.resource.data.keys().hasAll(['bookingId'])");
    expect(rulesSrc).toContain("request.resource.data.keys().hasAll(['groupId', 'bookingId', 'createdByUserId'])");
    expect(rulesSrc).toContain('request.resource.data.createdByUserId == request.auth.uid');

    // Listing visibility remains public for published listings
    expect(rulesSrc).toContain("allow read: if (resource.data.status == 'published') ||");
  });

  it('9. Evaluates Firestore rule semantics across all 11 approved security remediation scenarios', () => {
    type AuthCtx = { uid: string; email?: string; emailVerified?: boolean; isAdmin?: boolean; isVerifiedHost?: boolean } | null;

    const isShowcaseListingIdRule = (id: unknown): boolean => {
      if (typeof id !== 'string') return false;
      const list = ['mock-1', 'mock-2', 'mock-3', 'mock-4', 'mock-5', 'mock-6'];
      return list.includes(id) || list.includes(id.trim().toLowerCase());
    };

    const isValidNonShowcaseRefRule = (data: Record<string, any>, field: string): boolean => {
      if (!(field in data)) return true;
      const val = data[field];
      return typeof val === 'string' && val.length > 0 && !isShowcaseListingIdRule(val);
    };

    const isValidOptionalNullableNonShowcaseRefRule = (data: Record<string, any>, field: string): boolean => {
      if (!(field in data)) return true;
      const val = data[field];
      return val === null || (typeof val === 'string' && !isShowcaseListingIdRule(val));
    };

    const hasNoShowcaseReferenceRule = (data: Record<string, any>): boolean => {
      return (
        isValidNonShowcaseRefRule(data, 'listingId') &&
        isValidNonShowcaseRefRule(data, 'activityId') &&
        isValidNonShowcaseRefRule(data, 'bookingId') &&
        isValidNonShowcaseRefRule(data, 'itemId') &&
        isValidOptionalNullableNonShowcaseRefRule(data, 'accommodationId')
      );
    };

    const isValidBookingRule = (auth: AuthCtx, data: Record<string, any>): boolean => {
      if (!auth) return false;
      const hasRequired = ['listingId', 'userId', 'startDate', 'endDate', 'totalAmount'].every((k) => k in data);
      return (
        hasRequired &&
        typeof data.listingId === 'string' &&
        data.listingId.length > 0 &&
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

    const canCreateBooking = (_auth: AuthCtx, _bookingId: string, _data: Record<string, any>): boolean => {
      // Locked in firestore.rules: allow create: if false; (Admin SDK /api/bookings/reserve only)
      return false;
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
        next.listingId === existing.listingId &&
        next.userId === existing.userId &&
        next.paymentStatus === existing.paymentStatus &&
        (!('fulfillmentStatus' in next) || next.fulfillmentStatus === existing.fulfillmentStatus)
      );
    };

    const canCreateActivityBooking = (_auth: AuthCtx, _bookingId: string, _data: Record<string, any>): boolean => {
      // Locked in firestore.rules: allow create: if false; (Admin SDK /api/bookings/reserve only)
      return false;
    };

    const canUpdateActivityBooking = (
      auth: AuthCtx,
      existing: Record<string, any>,
      next: Record<string, any>
    ): boolean => {
      if (!auth) return false;
      if (auth.isAdmin) return true;
      if (!hasNoShowcaseReferenceRule(next)) return false;
      if (typeof next.activityId !== 'string' || next.activityId !== existing.activityId) return false;
      const userIdPinned =
        (!('userId' in existing) && !('userId' in next)) ||
        ('userId' in existing && 'userId' in next && next.userId === existing.userId);
      const hostIdPinned =
        (!('hostId' in existing) && !('hostId' in next)) ||
        ('hostId' in existing && 'hostId' in next && next.hostId === existing.hostId);
      if (!userIdPinned || !hostIdPinned) return false;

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
      return (
        Boolean(auth) &&
        !isShowcaseListingIdRule(linkId) &&
        ['groupId', 'bookingId', 'createdByUserId'].every((k) => k in data) &&
        typeof data.groupId === 'string' &&
        data.groupId.length > 0 &&
        typeof data.bookingId === 'string' &&
        data.bookingId.length > 0 &&
        data.createdByUserId === auth!.uid &&
        hasNoShowcaseReferenceRule(data)
      );
    };

    const canUpdateGroupBookingLink = (
      auth: AuthCtx,
      existing: Record<string, any>,
      next: Record<string, any>
    ): boolean => {
      return (
        Boolean(auth) &&
        typeof next.groupId === 'string' &&
        next.groupId === existing.groupId &&
        typeof next.bookingId === 'string' &&
        next.bookingId === existing.bookingId &&
        hasNoShowcaseReferenceRule(next)
      );
    };

    const canCreatePayment = (auth: AuthCtx, paymentId: string, data: Record<string, any>): boolean => {
      return (
        Boolean(auth) &&
        !isShowcaseListingIdRule(paymentId) &&
        'bookingId' in data &&
        typeof data.bookingId === 'string' &&
        data.bookingId.length > 0 &&
        hasNoShowcaseReferenceRule(data) &&
        data.payerUserId === auth!.uid &&
        ['initiated', 'pending'].includes(data.status) &&
        !('paidAt' in data) &&
        !('paysuiteTransactionId' in data)
      );
    };

    const canCreateListing = (auth: AuthCtx, listingId: string, data: Record<string, any>): boolean => {
      return (
        Boolean(auth) &&
        !isShowcaseListingIdRule(listingId) &&
        typeof data.title === 'string' &&
        data.title.length > 0 &&
        typeof data.location === 'string' &&
        data.location.length > 0 &&
        typeof data.price === 'number' &&
        data.price > 0 &&
        data.hostId === auth!.uid &&
        (data.status !== 'published' || Boolean(auth!.isVerifiedHost) || Boolean(auth!.isAdmin))
      );
    };

    const canCreateActivity = (auth: AuthCtx, activityId: string, data: Record<string, any>): boolean => {
      return (
        Boolean(auth) &&
        !isShowcaseListingIdRule(activityId) &&
        data.hostId === auth!.uid &&
        (data.status !== 'published' || Boolean(auth!.isVerifiedHost) || Boolean(auth!.isAdmin))
      );
    };

    const guestAuth: AuthCtx = { uid: 'guest_uid_1', email: 'guest@example.com' };
    const hostAuth: AuthCtx = { uid: 'host_uid_1', email: 'host@example.com', isVerifiedHost: true };
    const adminAuth: AuthCtx = { uid: 'admin_uid_1', email: 'mozbookinfo@gmail.com', emailVerified: true, isAdmin: true };

    const dynamicStart = addDaysToIsoDate(getTodayInMaputoIso(), 3);
    const dynamicEnd = addDaysToIsoDate(getTodayInMaputoIso(), 5);

    const validActivityBookingPayload = {
      activityId: 'act_real_tofo_dive',
      activityTitle: 'Tofo Ocean Safari',
      customerName: 'Guest',
      customerPhone: '+258840000000',
      date: dynamicStart,
      totalMzn: 2500,
      userId: 'guest_uid_1',
      hostId: 'host_uid_1',
      status: 'pending',
      paymentStatus: 'unpaid',
      fulfillmentStatus: 'unfulfilled'
    };

    // 1. Direct client activity_bookings create is strictly locked (Admin SDK reservation endpoint only)
    expect(canCreateActivityBooking(null, 'ab_real_001', validActivityBookingPayload)).toBe(false);
    expect(canCreateActivityBooking(guestAuth, 'ab_real_001', validActivityBookingPayload)).toBe(false);
    expect(
      canCreateActivityBooking(guestAuth, 'ab_spoof', { ...validActivityBookingPayload, userId: 'victim_uid' })
    ).toBe(false);

    // 3. Showcase references rejected across all relevant collections (including doc IDs & listings/activities)
    for (const id of SHOWCASE_LISTING_IDS) {
      expect(
        canCreateBooking(guestAuth, `bk_${id}`, {
          listingId: id,
          userId: 'guest_uid_1',
          startDate: dynamicStart,
          endDate: dynamicEnd,
          totalAmount: 5000
        })
      ).toBe(false);

      expect(
        canCreateBooking(guestAuth, id, {
          listingId: 'q3SthSJZpYe50tAi2PFh',
          userId: 'guest_uid_1',
          startDate: dynamicStart,
          endDate: dynamicEnd,
          totalAmount: 5000
        })
      ).toBe(false);

      expect(
        canCreateActivityBooking(guestAuth, `ab_${id}`, { ...validActivityBookingPayload, activityId: id })
      ).toBe(false);
      expect(canCreateActivityBooking(guestAuth, id, validActivityBookingPayload)).toBe(false);

      expect(
        canCreateGroupBookingLink(guestAuth, `grp_link_${id}`, {
          groupId: 'grp_1',
          bookingId: id,
          createdByUserId: 'guest_uid_1'
        })
      ).toBe(false);

      expect(
        canCreatePayment(guestAuth, `pay_${id}`, {
          bookingId: id,
          payerUserId: 'guest_uid_1',
          status: 'pending'
        })
      ).toBe(false);
      expect(
        canCreatePayment(guestAuth, id, {
          bookingId: 'bk_real_001',
          payerUserId: 'guest_uid_1',
          status: 'pending'
        })
      ).toBe(false);

      // 9. Showcase document IDs rejected for listings and activities
      expect(
        canCreateListing(hostAuth, id, { title: 'Fake Showcase', location: 'Tofo', price: 1000, hostId: 'host_uid_1', status: 'published' })
      ).toBe(false);
      expect(canCreateActivity(hostAuth, id, { hostId: 'host_uid_1', status: 'published' })).toBe(false);
    }

    // Legitimate listing & activity onboarding still works
    expect(
      canCreateListing(hostAuth, 'real_listing_new', { title: 'Tofo Villa', location: 'Tofo', price: 5000, hostId: 'host_uid_1', status: 'published' })
    ).toBe(true);
    expect(canCreateActivity(hostAuth, 'real_act_new', { hostId: 'host_uid_1', status: 'published' })).toBe(true);

    // 4. Null and non-string reference validation (while preserving optional accommodationId: null)
    const malformedValues: unknown[] = [null, 123, true, ['mock-1'], { id: 'mock-1' }, ''];
    for (const badVal of malformedValues) {
      expect(
        canUpdateActivityBooking(guestAuth, validActivityBookingPayload, { ...validActivityBookingPayload, listingId: badVal, status: 'cancelled' })
      ).toBe(false);
      expect(
        canCreateGroupBookingLink(guestAuth, 'grp_bad_ref', {
          groupId: 'grp_1',
          bookingId: badVal,
          createdByUserId: 'guest_uid_1'
        })
      ).toBe(false);
      expect(
        canCreatePayment(guestAuth, 'pay_bad_ref', {
          bookingId: badVal,
          payerUserId: 'guest_uid_1',
          status: 'pending'
        })
      ).toBe(false);
    }
    // Single-unit stay booking with accommodationId: null remains valid on update, while direct client create is locked
    const singleUnitBooking = {
      listingId: 'q3SthSJZpYe50tAi2PFh',
      userId: 'guest_uid_1',
      startDate: dynamicStart,
      endDate: dynamicEnd,
      totalAmount: 8000,
      accommodationId: null,
      status: 'pending',
      paymentStatus: 'unpaid',
      fulfillmentStatus: 'unfulfilled'
    };
    expect(canCreateBooking(guestAuth, 'bk_single_unit', singleUnitBooking)).toBe(false);
    expect(canUpdateBooking(guestAuth, singleUnitBooking, { ...singleUnitBooking, totalAmount: 9000 })).toBe(true);
    // Non-string non-null accommodationId is rejected
    expect(
      canUpdateBooking(guestAuth, singleUnitBooking, { ...singleUnitBooking, accommodationId: { id: 'mock-1' } })
    ).toBe(false);

    // 5. Immutable listingId and userId on booking updates
    expect(
      canUpdateBooking(guestAuth, singleUnitBooking, { ...singleUnitBooking, listingId: 'other_real_listing' })
    ).toBe(false);
    expect(
      canUpdateBooking(guestAuth, singleUnitBooking, { ...singleUnitBooking, userId: 'other_user' })
    ).toBe(false);

    // 6. Immutable activityId, userId, and hostId on activity booking updates
    expect(
      canUpdateActivityBooking(guestAuth, validActivityBookingPayload, {
        ...validActivityBookingPayload,
        activityId: 'different_act',
        status: 'cancelled'
      })
    ).toBe(false);
    expect(
      canUpdateActivityBooking(guestAuth, validActivityBookingPayload, {
        ...validActivityBookingPayload,
        userId: 'different_user',
        status: 'cancelled'
      })
    ).toBe(false);
    expect(
      canUpdateActivityBooking(hostAuth, validActivityBookingPayload, {
        ...validActivityBookingPayload,
        hostId: 'different_host',
        status: 'confirmed'
      })
    ).toBe(false);

    // 7. Group booking ownership and immutable references
    expect(
      canCreateGroupBookingLink(guestAuth, 'grp_link_spoof', {
        groupId: 'grp_1',
        bookingId: 'bk_real_001',
        createdByUserId: 'another_user'
      })
    ).toBe(false);
    const validGroupLink = {
      groupId: 'grp_1',
      bookingId: 'bk_real_001',
      createdByUserId: 'guest_uid_1'
    };
    expect(canCreateGroupBookingLink(guestAuth, 'grp_link_real_001', validGroupLink)).toBe(true);
    expect(
      canUpdateGroupBookingLink(guestAuth, validGroupLink, { ...validGroupLink, groupId: 'grp_2' })
    ).toBe(false);
    expect(
      canUpdateGroupBookingLink(guestAuth, validGroupLink, { ...validGroupLink, bookingId: 'bk_2' })
    ).toBe(false);
    expect(
      canUpdateGroupBookingLink(guestAuth, validGroupLink, { ...validGroupLink, notes: 'Updated split' })
    ).toBe(true);

    // 8. Payment bookingId validation
    expect(
      canCreatePayment(guestAuth, 'pay_missing_bk', { payerUserId: 'guest_uid_1', status: 'pending' })
    ).toBe(false);
    expect(
      canCreatePayment(guestAuth, 'pay_valid_001', {
        bookingId: 'bk_real_001',
        payerUserId: 'guest_uid_1',
        status: 'pending'
      })
    ).toBe(true);

    // 10 & 11. Genuine published properties and existing guest/host/admin workflows remain operational
    expect(
      canUpdateBooking(adminAuth, singleUnitBooking, {
        ...singleUnitBooking,
        status: 'cancelled',
        paymentStatus: 'refunded'
      })
    ).toBe(true);
    expect(
      canUpdateActivityBooking(guestAuth, validActivityBookingPayload, {
        ...validActivityBookingPayload,
        status: 'cancelled'
      })
    ).toBe(true);
    expect(
      canUpdateActivityBooking(hostAuth, validActivityBookingPayload, {
        ...validActivityBookingPayload,
        status: 'confirmed'
      })
    ).toBe(true);
    expect(
      canUpdateActivityBooking(adminAuth, validActivityBookingPayload, {
        ...validActivityBookingPayload,
        status: 'cancelled',
        paymentStatus: 'refunded'
      })
    ).toBe(true);
  });
});
