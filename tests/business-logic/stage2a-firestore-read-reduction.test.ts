import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';

function readSrc(relPath: string): string {
  return fs.readFileSync(path.resolve(process.cwd(), relPath), 'utf8');
}

describe('Stage 2A — Firestore Read Reduction (PartnerDashboard & HostActivitiesDashboard)', () => {
  const partnerSrc = readSrc('src/pages/PartnerDashboard.tsx');
  const hostActivitiesSrc = readSrc('src/pages/HostActivitiesDashboard.tsx');

  describe('PartnerDashboard.tsx read deduplication', () => {
    it('does not call getHostEarnings, getHostTransportServices, or getHostTravelPackages', () => {
      expect(partnerSrc).not.toContain('getHostEarnings(');
      expect(partnerSrc).not.toContain('getHostTransportServices(');
      expect(partnerSrc).not.toContain('getHostTravelPackages(');
    });

    it('queries activities_trips, activity_bookings, and operator_inventory_debits only once per load', () => {
      expect(partnerSrc.match(/getActivitiesTrips\(\s*\{\s*hostId:\s*user\.uid\s*\}\s*\)/g)).toHaveLength(1);
      expect(partnerSrc.match(/getHostBookings\(user\.uid\)/g)).toHaveLength(1);
      expect(partnerSrc.match(/getOperatorDebits\(user\.uid\)/g)).toHaveLength(1);
    });

    it('derives transport and DMC package counts from the single host activities_trips result', () => {
      expect(partnerSrc).toContain("type === 'transport'");
      expect(partnerSrc).toContain("type === 'dmc_package'");
    });

    it('uses /api/partner/financials/overview as the single authoritative financial source without duplicate client getDocs', () => {
      expect(partnerSrc).toContain("fetch('/api/partner/financials/overview'");
      expect(partnerSrc).not.toContain('getDocs(');
      expect(partnerSrc).not.toContain("collection(db, 'payout_requests')");
      expect(partnerSrc).not.toContain("collection(db, 'refunds')");
      expect(partnerSrc).not.toContain("collection(db, 'payments')");
    });

    it('preserves 85% partner share commission calculation and notifications fetch', () => {
      expect(partnerSrc).toContain('calculateCommission(totalGross)');
      expect(partnerSrc).toContain('PARTNER_SHARE_PERCENT');
      expect(partnerSrc).toContain('MOZBOOK_COMMISSION_PERCENT');
      expect(partnerSrc).toContain("fetch('/api/partner/notifications'");
    });

    it('depends on primitive user.uid instead of unstable user object reference in load effect', () => {
      expect(partnerSrc).toContain('const currentUserId = user?.uid ?? null;');
      expect(partnerSrc).toMatch(/useEffect\(\(\)\s*=>\s*\{\s*loadPartnerData\(\);\s*\},\s*\[currentUserId\]\);/);
      expect(partnerSrc).not.toMatch(/useEffect\(\(\)\s*=>\s*\{\s*loadPartnerData\(\);\s*\},\s*\[user\]\);/);
    });

    it('never represents unavailable payout, refund, net available, or liability totals as confirmed zero', () => {
      expect(partnerSrc).not.toContain('completedPayoutsMzn: 0');
      expect(partnerSrc).not.toContain('completedRefundsMzn: 0');
      expect(partnerSrc).not.toContain('outstandingLiabilityMzn: 0');
      expect(partnerSrc).not.toContain('availableForPayoutMzn: 0');
      expect(partnerSrc).toContain('completedPayoutsMzn: null');
      expect(partnerSrc).toContain('completedRefundsMzn: null');
      expect(partnerSrc).toContain('availableForPayoutMzn: null');
      expect(partnerSrc).toContain('outstandingLiabilityMzn: null');
      expect(partnerSrc).toContain('setFinancialOverviewUnavailable(true);');
      expect(partnerSrc).toContain('setPartnerBookingsBreakdown([]);');
    });

    it('distinguishes confirmed numeric zero from unavailable null values and renders an unavailable notice', () => {
      expect(partnerSrc).toContain('const toFiniteNumberOrNull = (value: unknown): number | null =>');
      expect(partnerSrc).toContain('const formatMznOrUnavailable = (value: number | null, isLoading: boolean): string =>');
      expect(partnerSrc).toContain("if (value !== null) return `MZN ${value.toLocaleString()}`;");
      expect(partnerSrc).toContain("return isLoading ? 'Loading...' : 'Unavailable';");
      expect(partnerSrc).toContain('Payout &amp; Refund Totals Currently Unavailable');
      expect(partnerSrc).toContain('Completed Payouts: <strong>{formatMznOrUnavailable(earnings.completedPayoutsMzn, loading)}</strong>');
      expect(partnerSrc).toContain('Completed Refunds: <strong>{formatMznOrUnavailable(earnings.completedRefundsMzn, loading)}</strong>');
      expect(partnerSrc).toContain('Net Available Payout: <strong>{formatMznOrUnavailable(earnings.availableForPayoutMzn, loading)}</strong>');
      expect(partnerSrc).toContain('earnings.outstandingLiabilityMzn !== null && earnings.outstandingLiabilityMzn > 0');
    });
  });

  describe('HostActivitiesDashboard.tsx redirect read elimination', () => {
    it('does not trigger loadData() automatically on mount before redirecting', () => {
      expect(hostActivitiesSrc).not.toMatch(/useEffect\(\(\)\s*=>\s*\{\s*loadData\(\);\s*\},\s*\[\]\);/);
    });

    it('keeps automatic redirect to /partner/dashboard intact', () => {
      expect(hostActivitiesSrc).toContain("navigate(`/partner/dashboard?${searchParams.toString()}`, { replace: true });");
    });

    it('guards loadData with user?.uid and never calls unscoped getHostBookings() or getHostEarnings()', () => {
      expect(hostActivitiesSrc).toMatch(/const loadData = async \(\) => \{\s*if \(!user\?\.uid\)/);
      expect(hostActivitiesSrc).not.toContain('getHostBookings()');
      expect(hostActivitiesSrc).not.toContain('getHostEarnings()');
      expect(hostActivitiesSrc).toContain('getHostBookings(user.uid)');
      expect(hostActivitiesSrc).toContain('getHostEarnings(user.uid)');
    });
  });
});
