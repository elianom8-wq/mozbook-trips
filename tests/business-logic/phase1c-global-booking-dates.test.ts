import { describe, it, expect, beforeEach, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import {
  addDaysToIsoDate,
  formatIsoDateCalendar,
  getTodayInMaputoIso,
  parseIsoDateToUtcMs,
  validateExperienceBookingDate,
  validateStayMinimumDuration,
} from '../../src/utils/minimumStay';
import {
  InventoryError,
  memoryBookings,
  memoryExperienceSlots,
  memoryStaySlots,
  memorySuspendedHosts,
  memorySuspendedUsers,
  rescheduleExperienceBooking,
  reserveExperienceInventory,
  reserveExperienceInventoryInMemory,
  reserveStayInventory,
  reserveStayInventoryInMemory,
} from '../../src/server/inventoryService';
import * as paymentService from '../../src/server/paymentService';
import * as paysuiteClient from '../../src/server/paysuiteClient';
import { calculateCustomerExperiencePriceBreakdown } from '../../src/utils/listingFees';
import { getActivityRegularBasePrice, getEffectiveActivityOfferPrice } from '../../src/services/activityTripService';
import { resolveActivityEffectiveBasePrice } from '../../src/server/listingAuthorization';
import { formatOfferDateRange } from '../../src/services/listingService';
import * as firebaseEnv from '../../src/config/firebaseEnvironment';
import { createHmac } from 'crypto';

let activeAdminDbMock: any = null;

vi.mock('firebase-admin/app', () => ({
  getApps: () => [{ name: 'mock-admin' }],
  initializeApp: () => ({ name: 'mock-admin' }),
}));

vi.mock('firebase-admin/firestore', () => ({
  getFirestore: () => ({
    collection: (coll: string) => {
      if (!activeAdminDbMock) {
        throw new Error('activeAdminDbMock is not configured for this test');
      }
      return activeAdminDbMock.collection(coll);
    },
    runTransaction: (fn: any) => {
      if (!activeAdminDbMock) {
        throw new Error('activeAdminDbMock is not configured for this test');
      }
      return activeAdminDbMock.runTransaction(fn);
    },
  }),
  FieldValue: {
    serverTimestamp: () => 'MOCK_SERVER_TIMESTAMP',
  },
}));

describe('Phase 1C — Global Booking Date Rule, Payment Safety & Pricing Parity', () => {
  beforeEach(() => {
    memoryBookings.clear();
    memoryExperienceSlots.clear();
    memoryStaySlots.clear();
    memorySuspendedUsers.clear();
    memorySuspendedHosts.clear();
    activeAdminDbMock = null;
    vi.restoreAllMocks();
  });

  describe('1. Dynamic Africa/Maputo Today & Calendar Utilities', () => {
    it('computes today in Africa/Maputo dynamically across UTC midnight (21:59Z vs 22:00Z)', () => {
      expect(getTodayInMaputoIso(new Date('2026-12-12T21:59:59.000Z'))).toBe('2026-12-12');
      expect(getTodayInMaputoIso(new Date('2026-12-12T22:00:00.000Z'))).toBe('2026-12-13');
    });

    it('formats ISO calendar dates strictly in UTC calendar coordinates without backward day shift', () => {
      const formatted = formatIsoDateCalendar('2026-12-12', {
        day: 'numeric',
        month: 'short',
        year: 'numeric',
      });
      expect(formatted).toBe('12 Dec 2026');

      const offerRange = formatOfferDateRange('2026-12-12', '2026-12-20');
      expect(offerRange).toContain('12 December');
      expect(offerRange).toContain('20 December');
    });

    it('rejects calendar rollovers like 2026-02-30 and malformed date strings', () => {
      expect(parseIsoDateToUtcMs('2026-02-30')).toBeNull();
      expect(parseIsoDateToUtcMs('2026-13-01')).toBeNull();
      expect(parseIsoDateToUtcMs('not-a-date')).toBeNull();
      expect(parseIsoDateToUtcMs('2026-12-12')).not.toBeNull();
    });
  });

  describe('2. Global Non-Past Date Rule Across All Booking Categories', () => {
    it('enforces today allowed, tomorrow/future allowed, and yesterday/past rejected for Stays', () => {
      const refToday = getTodayInMaputoIso();
      const yesterday = addDaysToIsoDate(refToday, -1);
      const tomorrow = addDaysToIsoDate(refToday, 1);
      const nextWeek = addDaysToIsoDate(refToday, 7);

      expect(
        validateStayMinimumDuration({ checkInDate: refToday, checkOutDate: tomorrow, minNights: null }).valid
      ).toBe(true);
      expect(
        validateStayMinimumDuration({ checkInDate: tomorrow, checkOutDate: nextWeek, minNights: null }).valid
      ).toBe(true);
      expect(
        validateStayMinimumDuration({ checkInDate: yesterday, checkOutDate: refToday, minNights: null }).valid
      ).toBe(true);
      expect(
        validateStayMinimumDuration({ checkInDate: '2026-02-30', checkOutDate: tomorrow, minNights: null }).valid
      ).toBe(false);

      const now = Date.now();
      const nowIso = new Date(now).toISOString();
      const expIso = new Date(now + 15 * 60 * 1000).toISOString();

      const todayStay = reserveStayInventoryInMemory(
        {
          listingId: 'stay_today_1',
          listingTitle: 'Maputo Bay Suite',
          hostId: 'host_stay_1',
          startDate: refToday,
          endDate: tomorrow,
          nights: 1,
          adults: 2,
          children: 0,
          totalGuests: 2,
          customerUserId: 'guest_1',
          customerName: 'Guest',
          customerEmail: 'guest@example.com',
          customerPhone: '+258840000001',
          totalAmount: 4500,
          status: 'published',
        },
        [refToday],
        'bk_stay_today',
        'MB-STAY-TODAY',
        now,
        nowIso,
        expIso
      );
      expect(todayStay.startDate).toBe(refToday);

      expect(() =>
        reserveStayInventoryInMemory(
          {
            listingId: 'stay_today_1',
            listingTitle: 'Maputo Bay Suite',
            hostId: 'host_stay_1',
            startDate: yesterday,
            endDate: refToday,
            nights: 1,
            adults: 2,
            children: 0,
            totalGuests: 2,
            customerUserId: 'guest_1',
            customerName: 'Guest',
            customerEmail: 'guest@example.com',
            customerPhone: '+258840000001',
            totalAmount: 4500,
            status: 'published',
          },
          [yesterday],
          'bk_stay_past',
          'MB-STAY-PAST',
          now,
          nowIso,
          expIso
        )
      ).toThrowError(InventoryError);
    });

    it('enforces today allowed, yesterday rejected, and schedule/blocked date restrictions for Activities, Trips, Transport & DMC Packages', () => {
      const today = getTodayInMaputoIso();
      const yesterday = addDaysToIsoDate(today, -1);
      const tomorrow = addDaysToIsoDate(today, 1);
      const nextWeek = addDaysToIsoDate(today, 7);

      const categories: Array<'activity' | 'trip' | 'transport' | 'dmc_package'> = [
        'activity',
        'trip',
        'transport',
        'dmc_package',
      ];

      for (const category of categories) {
        expect(
          validateExperienceBookingDate({
            date: today,
            activityType: category,
            referenceTodayIso: today,
          }).valid
        ).toBe(true);

        expect(
          validateExperienceBookingDate({
            date: tomorrow,
            activityType: category,
            referenceTodayIso: today,
          }).valid
        ).toBe(true);

        expect(
          validateExperienceBookingDate({
            date: yesterday,
            activityType: category,
            referenceTodayIso: today,
          }).valid
        ).toBe(false);

        expect(
          validateExperienceBookingDate({
            date: '2026-02-31',
            activityType: category,
            referenceTodayIso: today,
          }).valid
        ).toBe(false);
      }

      // Blocked dates rejected
      expect(
        validateExperienceBookingDate({
          date: tomorrow,
          activityType: 'activity',
          blockedDates: [tomorrow],
          referenceTodayIso: today,
        }).valid
      ).toBe(false);

      // Specific dates schedule rejected for unlisted date
      expect(
        validateExperienceBookingDate({
          date: tomorrow,
          activityType: 'activity',
          scheduleType: 'specific_dates',
          specificDates: [nextWeek],
          referenceTodayIso: today,
        }).valid
      ).toBe(false);
      expect(
        validateExperienceBookingDate({
          date: nextWeek,
          activityType: 'activity',
          scheduleType: 'specific_dates',
          specificDates: [nextWeek],
          referenceTodayIso: today,
        }).valid
      ).toBe(true);

      // DMC departure dates enforced when configured
      expect(
        validateExperienceBookingDate({
          date: tomorrow,
          activityType: 'dmc_package',
          scheduleType: 'scheduled_dates',
          departureDates: [nextWeek],
          referenceTodayIso: today,
        }).valid
      ).toBe(false);
      expect(
        validateExperienceBookingDate({
          date: nextWeek,
          activityType: 'dmc_package',
          scheduleType: 'scheduled_dates',
          departureDates: [nextWeek],
          referenceTodayIso: today,
        }).valid
      ).toBe(true);

      // In-memory reservation honors same validation rules
      const now = Date.now();
      const nowIso = new Date(now).toISOString();
      const expIso = new Date(now + 15 * 60 * 1000).toISOString();

      expect(() =>
        reserveExperienceInventoryInMemory(
          {
            activityId: 'exp_mem_1',
            activityTitle: 'Inhaca Ferry Transfer',
            activityType: 'transport',
            hostId: 'host_tr_1',
            date: yesterday,
            totalGuests: 2,
            customerUserId: 'guest_tr_1',
            customerName: 'Guest',
            customerEmail: 'g@example.com',
            customerPhone: '+258840000009',
            totalMzn: 3000,
            status: 'published',
          },
          `exp_mem_1_${yesterday}`,
          2,
          'bk_exp_past_mem',
          'MB-TR-PAST',
          now,
          nowIso,
          expIso
        )
      ).toThrowError(InventoryError);
    });

    it('rejects rescheduling to yesterday or invalid dates in rescheduleExperienceBooking', async () => {
      const yesterday = addDaysToIsoDate(getTodayInMaputoIso(), -1);
      await expect(
        rescheduleExperienceBooking({
          bookingId: 'ab_any',
          newDate: yesterday,
          user: { uid: 'host_1' },
          initiatedBy: 'operator',
        })
      ).rejects.toMatchObject({
        name: 'InventoryError',
        statusCode: 400,
      });

      await expect(
        rescheduleExperienceBooking({
          bookingId: 'ab_any',
          newDate: '2026-02-30',
          user: { uid: 'host_1' },
          initiatedBy: 'operator',
        })
      ).rejects.toMatchObject({
        name: 'InventoryError',
        statusCode: 400,
      });
    });

    it('enforces listing specificDates inside Firestore reserveExperienceInventory transaction', async () => {
      const today = getTodayInMaputoIso();
      const tomorrow = addDaysToIsoDate(today, 1);
      const nextWeek = addDaysToIsoDate(today, 7);

      const mockActivityDoc = {
        status: 'published',
        hostId: 'host_exp_sched',
        type: 'activity',
        scheduleType: 'specific_dates',
        specificDates: [nextWeek],
        pricingType: 'per_person',
        priceAdult: 2500,
        maxGuests: 10,
      };

      const mockDb = {
        collection: (coll: string) => ({
          where: () => ({
            where: () => ({
              get: async () => ({ empty: true, forEach: () => {} }),
            }),
            get: async () => ({ empty: true, forEach: () => {} }),
          }),
          doc: (id: string) => ({
            path: `${coll}/${id}`,
            get: async () => {
              if (coll === 'activities_trips') {
                return { exists: true, data: () => mockActivityDoc };
              }
              return { exists: false, data: () => undefined };
            },
            set: async () => {},
          }),
        }),
        runTransaction: async (fn: (tx: any) => Promise<any>) => {
          const tx = {
            get: async (ref: any) => {
              if (ref.path.startsWith('activities_trips/')) {
                return { exists: true, data: () => mockActivityDoc };
              }
              return { exists: false, data: () => undefined };
            },
            set: () => {},
          };
          return fn(tx);
        },
      };

      vi.spyOn(paymentService, 'getPrivilegedFirestore').mockReturnValue(mockDb as any);

      await expect(
        reserveExperienceInventory({
          activityId: 'act_sched_only',
          activityTitle: 'Scheduled Dhow Charter',
          activityType: 'activity',
          hostId: 'host_exp_sched',
          date: tomorrow,
          totalGuests: 2,
          customerUserId: 'guest_sched',
          customerName: 'Guest',
          customerEmail: 'g@example.com',
          customerPhone: '+258840000010',
          totalMzn: 5000,
        })
      ).rejects.toMatchObject({
        name: 'InventoryError',
        statusCode: 400,
      });
    });
  });

  describe('3. Payment Intent & PaySuite Webhook Date / Hold Guards', () => {
    it('rejects createPaymentIntent for past start dates or expired holds without in-flight grace', async () => {
      vi.spyOn(firebaseEnv, 'getFirestoreRestDocumentUrl').mockImplementation(
        (coll, id) => `http://127.0.0.1:8080/v1/projects/demo-mozbookings-test/databases/(default)/documents/${coll}/${id}`
      );
      const today = getTodayInMaputoIso();
      const yesterday = addDaysToIsoDate(today, -1);
      const tomorrow = addDaysToIsoDate(today, 1);

      // 1. Past start date booking -> 400
      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          fields: {
            listingId: { stringValue: 'real_listing_123' },
            userId: { stringValue: 'guest_pay_1' },
            startDate: { stringValue: yesterday },
            endDate: { stringValue: today },
            totalAmount: { integerValue: '5000' },
            currency: { stringValue: 'MZN' },
            status: { stringValue: 'pending' },
            paymentStatus: { stringValue: 'unpaid' },
          },
        }),
      } as any);

      await expect(
        paymentService.createPaymentIntent({
          bookingId: 'bk_past_date_pay',
          bookingCategory: 'stay',
          paymentMethod: 'mpesa',
          authenticatedUser: { uid: 'guest_pay_1', email: 'guest@example.com', idToken: 'tok_1' },
        })
      ).rejects.toMatchObject({ statusCode: 400 });

      // 2. Future start date, expired hold and NO paymentInFlight -> 400
      const expiredIso = new Date(Date.now() - 60_000).toISOString();
      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          fields: {
            listingId: { stringValue: 'real_listing_123' },
            userId: { stringValue: 'guest_pay_1' },
            startDate: { stringValue: tomorrow },
            endDate: { stringValue: addDaysToIsoDate(tomorrow, 2) },
            totalAmount: { integerValue: '5000' },
            currency: { stringValue: 'MZN' },
            holdExpiresAt: { stringValue: expiredIso },
            status: { stringValue: 'pending' },
            paymentStatus: { stringValue: 'unpaid' },
          },
        }),
      } as any);

      vi.spyOn(paymentService, 'getPrivilegedFirestore').mockImplementation(() => {
        throw new Error('offline');
      });

      await expect(
        paymentService.createPaymentIntent({
          bookingId: 'bk_expired_hold_pay',
          bookingCategory: 'stay',
          paymentMethod: 'mpesa',
          authenticatedUser: { uid: 'guest_pay_1', email: 'guest@example.com', idToken: 'tok_1' },
        })
      ).rejects.toMatchObject({ statusCode: 400 });
    });

    it('webhook rejects confirmation for past dates or expired holds while preserving in-flight grace & idempotency', async () => {
      const today = getTodayInMaputoIso();
      const yesterday = addDaysToIsoDate(today, -1);
      const tomorrow = addDaysToIsoDate(today, 1);

      process.env.PAYSUITE_WEBHOOK_SECRET = 'test_phase1c_secret';
      const sign = (body: any) =>
        createHmac('sha256', process.env.PAYSUITE_WEBHOOK_SECRET!)
          .update(JSON.stringify(body))
          .digest('hex');

      const makeAdminDb = (paymentData: any, bookingData: any) => ({
        collection: (coll: string) => ({
          where: () => ({
            limit: () => ({
              get: async () => ({
                empty: false,
                docs: [{ id: 'pay_doc_1', data: () => paymentData }],
              }),
            }),
          }),
          doc: (id: string) => ({
            path: `${coll}/${id}`,
            get: async () => {
              if (coll === 'payments') return { exists: true, data: () => paymentData };
              if (coll === 'bookings' || coll === 'activity_bookings') return { exists: true, data: () => bookingData };
              return { exists: false, data: () => undefined };
            },
          }),
        }),
        runTransaction: async () => {},
      });

      // A. Past booking date rejected with 400
      activeAdminDbMock = makeAdminDb(
        {
          bookingId: 'bk_wh_past',
          bookingCategory: 'stay',
          bookingRef: 'MB-WH-PAST',
          amount: 5000,
          currency: 'MZN',
          status: 'pending',
        },
        {
          startDate: yesterday,
          endDate: today,
          totalAmount: 5000,
          currency: 'MZN',
          status: 'pending',
          paymentStatus: 'unpaid',
        }
      );
      vi.spyOn(paymentService, 'getPrivilegedFirestore').mockReturnValue(activeAdminDbMock as any);
      const payloadPast = {
        event: 'payment.success',
        data: { id: 'ps_past_1', amount: 5000, status: 'paid' },
      };
      const resPast = await paymentService.processPaySuiteWebhook(
        payloadPast as any,
        JSON.stringify(payloadPast),
        sign(payloadPast)
      );
      expect(resPast.success).toBe(false);
      expect(resPast.statusCode).toBe(400);

      // B. Expired unpaid hold without paymentInFlight rejected with 409
      const expiredIso = new Date(Date.now() - 120_000).toISOString();
      activeAdminDbMock = makeAdminDb(
        {
          bookingId: 'bk_wh_exp',
          bookingCategory: 'stay',
          bookingRef: 'MB-WH-EXP',
          amount: 5000,
          currency: 'MZN',
          status: 'pending',
        },
        {
          startDate: tomorrow,
          endDate: addDaysToIsoDate(tomorrow, 2),
          totalAmount: 5000,
          currency: 'MZN',
          holdExpiresAt: expiredIso,
          status: 'pending',
          paymentStatus: 'unpaid',
        }
      );
      vi.spyOn(paymentService, 'getPrivilegedFirestore').mockReturnValue(activeAdminDbMock as any);
      const payloadExp = {
        event: 'payment.success',
        data: { id: 'ps_exp_1', amount: 5000, status: 'paid' },
      };
      const resExp = await paymentService.processPaySuiteWebhook(
        payloadExp as any,
        JSON.stringify(payloadExp),
        sign(payloadExp)
      );
      expect(resExp.success).toBe(false);
      expect(resExp.statusCode).toBe(409);

      // C. Already settled payment keeps idempotency 200 even after date passes
      activeAdminDbMock = makeAdminDb(
        {
          bookingId: 'bk_wh_paid',
          bookingCategory: 'stay',
          bookingRef: 'MB-WH-PAID',
          amount: 5000,
          currency: 'MZN',
          status: 'paid',
        },
        {
          startDate: yesterday,
          endDate: today,
          totalAmount: 5000,
          currency: 'MZN',
          status: 'confirmed',
          paymentStatus: 'paid',
        }
      );
      vi.spyOn(paymentService, 'getPrivilegedFirestore').mockReturnValue(activeAdminDbMock as any);
      const payloadIdem = {
        event: 'payment.success',
        data: { id: 'ps_paid_1', amount: 5000, status: 'paid' },
      };
      const resIdem = await paymentService.processPaySuiteWebhook(
        payloadIdem as any,
        JSON.stringify(payloadIdem),
        sign(payloadIdem)
      );
      expect(resIdem.success).toBe(true);
      expect(resIdem.statusCode).toBe(200);
      expect(resIdem.status).toBe('already_settled');

      // D. Active paymentInFlight grace preserves payment hold
      const inFlightUntil = new Date(Date.now() + 300_000).toISOString();
      const { inspectBookingHoldState } = await import('../../src/server/inventoryService');
      const graceState = await inspectBookingHoldState(
        'bk_grace_1',
        'stay',
        {
          holdExpiresAt: expiredIso,
          paymentInFlightUntil: inFlightUntil,
          status: 'pending',
          paymentStatus: 'unpaid',
        },
        Date.now()
      );
      expect(graceState.isActive).toBe(true);
      expect(graceState.reason).toBe('booking_payment_in_flight');
    });
  });

  describe('4. Cross-Category Pricing & Promotion Lifecycle Parity', () => {
    it('aligns per_day, per_vehicle, and per_trip base price resolution across client, server auth, and listingFees', () => {
      const today = getTodayInMaputoIso();
      const nextWeek = addDaysToIsoDate(today, 7);

      for (const pricingType of ['per_day', 'per_vehicle', 'per_trip'] as const) {
        const transportOffering: any = {
          pricingType,
          priceAdult: 0,
          pricePerBooking: 12000,
          specialOffer: {
            enabled: true,
            offerName: 'Transport Promo',
            offerType: 'percentage' as const,
            discountPercent: 25,
            originalPrice: 12000,
            specialPrice: 9000,
            startDate: today,
            endDate: nextWeek,
          },
        };

        expect(getActivityRegularBasePrice(transportOffering)).toBe(12000);
        expect(getEffectiveActivityOfferPrice(transportOffering).currentPrice).toBe(9000);
        expect(resolveActivityEffectiveBasePrice(transportOffering)).toBe(12000);

        const breakdown = calculateCustomerExperiencePriceBreakdown({
          offering: transportOffering,
          adults: 2,
          children: 0,
          days: 1,
        });
        expect(breakdown.baseTotal).toBe(9000);
        expect(breakdown.totalPayable).toBe(9000);
      }
    });

    it('matches DMC TravelPackage breakdown across promos, single supplement, and partner service fee', () => {
      const today = getTodayInMaputoIso();
      const nextWeek = addDaysToIsoDate(today, 7);

      const dmcOffering = {
        type: 'dmc_package',
        pricingType: 'per_person',
        pricePerPersonMzn: 20000,
        singleSupplementMzn: 4000,
        durationDays: 4,
        partnerServiceFee: 1000,
        partnerServiceFeeBasis: 'per_person' as const,
        specialOffer: {
          enabled: true,
          offerType: 'fixed' as const,
          discountAmount: 2500,
          originalPrice: 20000,
          specialPrice: 17500,
          startDate: today,
          endDate: nextWeek,
        },
      };

      const breakdown = calculateCustomerExperiencePriceBreakdown({
        offering: dmcOffering,
        adults: 2,
        children: 0,
        totalGuests: 2,
        includeSingleSupplement: true,
        days: 4,
      });

      // (17500 * 2) + 4000 single supplement + (1000 * 2 partner service fee) = 35000 + 4000 + 2000 = 41000
      expect(breakdown.effectiveAdultPrice).toBe(17500);
      expect(breakdown.baseTotal).toBe(35000);
      expect(breakdown.singleSupplementFee).toBe(4000);
      expect(breakdown.partnerServiceFee).toBe(2000);
      expect(breakdown.totalPayable).toBe(41000);
    });

    it('verifies AccommodationUnitManager, CreateTravelPackage, and firestore.rules remediations', () => {
      const unitMgrSrc = fs.readFileSync(
        path.resolve(process.cwd(), 'src/components/AccommodationUnitManager.tsx'),
        'utf-8'
      );
      const presetHandlerSrc = unitMgrSrc.slice(
        unitMgrSrc.indexOf('const handleSelectPreset'),
        unitMgrSrc.indexOf('const handleToggleAmenity')
      );
      expect(presetHandlerSrc).toContain('deactivatePromotionForBasePriceChange');
      expect(presetHandlerSrc).not.toContain('setSpecialPrice(');

      const createPkgSrc = fs.readFileSync(
        path.resolve(process.cwd(), 'src/pages/CreateTravelPackage.tsx'),
        'utf-8'
      );
      expect(createPkgSrc).not.toContain("'2026-11-15'");
      expect(createPkgSrc).not.toContain("'2026-12-01'");
      expect(createPkgSrc).not.toContain("'2027-01-10'");

      const pkgDetailsSrc = fs.readFileSync(
        path.resolve(process.cwd(), 'src/pages/TravelPackageDetails.tsx'),
        'utf-8'
      );
      expect(pkgDetailsSrc).toContain('calculateCustomerExperiencePriceBreakdown');
      expect(pkgDetailsSrc).toContain('validateExperienceBookingDate');
      expect(pkgDetailsSrc).not.toContain("new Date().toISOString().split('T')[0]");

      const rulesSrc = fs.readFileSync(path.resolve(process.cwd(), 'firestore.rules'), 'utf-8');
      expect(rulesSrc).toContain('function isValidIsoDateString(d)');
      expect(rulesSrc).toContain('function hasValidAccommodationUnits(data)');
      expect(rulesSrc).toContain('function resolveActivityRegularPrice(data)');
      expect(rulesSrc).toContain('request.resource.data.totalAmount == resource.data.totalAmount');
      expect(rulesSrc).toContain('request.resource.data.totalMzn == resource.data.totalMzn');
    });
  });
});
