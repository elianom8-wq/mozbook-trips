import React, { useEffect, useState } from 'react';
import { useParams, useNavigate, Link, useSearchParams } from 'react-router-dom';
import { createStayBooking } from '../services/bookingService';
import { Booking } from '../types/booking';
import { auth } from '../firebase';
import CheckoutSummaryModal from '../components/CheckoutSummaryModal';
import AddToTripButton from '../components/AddToTripButton';
import { withTravelGroup } from '../utils/tripPlan';
import { 
  Star, 
  MessageCircle, 
  ChevronLeft, 
  Share, 
  Heart, 
  MapPin, 
  Shield, 
  Clock,
  ArrowRight,
  Calendar as CalendarIcon,
  Trees,
  Building2,
  Building,
  Palmtree,
  Home as HomeIcon,
  Tent,
  LayoutGrid,
  CheckCircle2,
  CreditCard,
  ExternalLink,
  ShieldCheck,
  Moon,
  Wifi,
  Waves,
  Wind,
  Tv,
  Globe,
  UtensilsCrossed,
  Car,
  Laptop,
  Shirt,
  Zap,
  Flame,
  Sun,
  FlameKindling,
  Dumbbell,
  Dog,
  Check,
  Edit3,
  Tag,
  Sparkles,
  Bed,
  Users,
  AlertCircle,
  RefreshCw,
  Lock
} from 'lucide-react';
import {
  getListingByIdWithStatus,
  Listing,
  ListingFetchErrorKind,
  ListingFetchResult,
  formatOfferDateRange,
  formatPhysicalAddress,
} from '../services/listingService';
import {
  buildImageSrcSet,
  ImageVariantsMap,
  normalizeListingGallery,
  resolveListingImageUrl,
} from '../services/imageOptimizationService';
import { evaluatePromotion, formatPromotionBadgeLabel, getEffectiveListingOfferPrice } from '../utils/pricingEngine';
import { travelGroupService } from '../services/travelGroupService';
import { useAuth } from '../context/AuthContext';
import { AMENITIES_LIST } from '../data/amenities';
import { calculateCustomerStayPriceBreakdown } from '../utils/listingFees';
import { LODGE_AMENITIES } from '../data/lodgeAccommodations';
import { isShowcaseListingId } from '../data/mockListings';
import {
  getConfiguredMinNights,
  addDaysToIsoDate,
  getTodayInMaputoIso,
  sanitizeSearchDateRange,
  getEffectiveListingAvailabilityWindow,
  validateBookingDateRange,
  validateStayMinimumDuration,
} from '../utils/minimumStay';

const TYPE_ICONS: Record<string, React.ComponentType<{ size?: number; className?: string }>> = {
  'normal residence': HomeIcon,
  'city residence': Building,
  'country residence': Trees,
  'studio apartment': LayoutGrid,
  'lodge': Building2,
  'beachfront residence': Palmtree,
  'apartment home residence': HomeIcon,
  'outdoor residence': Tent,
};

const getAmenityIcon = (iconName: string) => {
  switch (iconName) {
    case 'Wifi': return Wifi;
    case 'Waves': return Waves;
    case 'Wind': return Wind;
    case 'Tv': return Tv;
    case 'UtensilsCrossed': return UtensilsCrossed;
    case 'Car': return Car;
    case 'Laptop': return Laptop;
    case 'Shirt': return Shirt;
    case 'Zap': return Zap;
    case 'Flame': return Flame;
    case 'Sun': return Sun;
    case 'FlameKindling': return FlameKindling;
    case 'Dumbbell': return Dumbbell;
    case 'Dog': return Dog;
    case 'Palmtree': return Palmtree;
    case 'ShieldCheck': return ShieldCheck;
    default: return Check;
  }
};

export default function ListingDetails() {
  const { id } = useParams<{ id: string }>();
  const [searchParams] = useSearchParams();
  const [listing, setListing] = useState<Listing | null>(null);
  const [fetchStatus, setFetchStatus] = useState<ListingFetchResult['status'] | 'idle'>('idle');
  const [fetchErrorKind, setFetchErrorKind] = useState<ListingFetchErrorKind | undefined>(undefined);
  const [loading, setLoading] = useState(true);
  const [retryNonce, setRetryNonce] = useState(0);
  const [failedImageKeys, setFailedImageKeys] = useState<Record<string, boolean>>({});
  const [hostPhotoFailed, setHostPhotoFailed] = useState(false);
  const [copiedShare, setCopiedShare] = useState(false);
  const [isSaved, setIsSaved] = useState(false);
  const { login, user, isAdmin } = useAuth();
  const navigate = useNavigate();

  // Stay Reservation Configuration State (Unauthenticated users can configure without login)
  const [checkInDate, setCheckInDate] = useState<string>('');
  const [checkOutDate, setCheckOutDate] = useState<string>('');
  const [adults, setAdults] = useState<number>(2);
  const [children, setChildren] = useState<number>(0);
  const [isSubmitting, setIsSubmitting] = useState<boolean>(false);
  const [createdBooking, setCreatedBooking] = useState<Booking | null>(null);
  const [bookingError, setBookingError] = useState<string | null>(null);
  const [showCheckoutModal, setShowCheckoutModal] = useState<boolean>(false);
  const [selectedAccommodationId, setSelectedAccommodationId] = useState<string | null>(null);

  useEffect(() => {
    // Only pre-populate booking dates when explicit, valid, non-past search dates are present in URL params.
    // Direct property visits, reloads without query dates, and searches without dates always start blank.
    const carriedDates = sanitizeSearchDateRange({
      checkIn: searchParams.get('checkIn'),
      checkOut: searchParams.get('checkOut'),
    });
    setCheckInDate(carriedDates.isExplicitValid ? carriedDates.checkIn : '');
    setCheckOutDate(carriedDates.isExplicitValid ? carriedDates.checkOut : '');
    const carriedAdults = Number(searchParams.get('adults'));
    if (Number.isInteger(carriedAdults) && carriedAdults >= 1 && carriedAdults <= 10) {
      setAdults(carriedAdults);
      const carriedChildren = Number(searchParams.get('children'));
      setChildren(Number.isInteger(carriedChildren) && carriedChildren >= 0 && carriedChildren <= 5 ? carriedChildren : 0);
    }
    setBookingError(null);
  }, [id, searchParams]);

  // Keep selected accommodation synchronized with query params without re-fetching Firestore
  useEffect(() => {
    if (!listing) return;
    const activeUnits = Array.isArray(listing.accommodations)
      ? listing.accommodations.filter((u) => u && u.active !== false)
      : [];
    const paramUnitId = searchParams.get('accommodationId');
    const matched =
      (paramUnitId && activeUnits.find((u) => u.id === paramUnitId)) || activeUnits[0] || null;
    setSelectedAccommodationId(matched?.id || null);
  }, [listing, searchParams]);

  const prevUserUidRef = React.useRef<string | undefined>(user?.uid);
  useEffect(() => {
    if (prevUserUidRef.current !== user?.uid) {
      prevUserUidRef.current = user?.uid;
      if (fetchStatus === 'permission_denied') {
        setRetryNonce((n) => n + 1);
      }
    }
  }, [user?.uid, fetchStatus]);

  useEffect(() => {
    if (!id) {
      setListing(null);
      setFetchStatus('not_found');
      setFetchErrorKind(undefined);
      setLoading(false);
      return;
    }

    let cancelled = false;
    setLoading(true);
    setFailedImageKeys({});
    setHostPhotoFailed(false);

    getListingByIdWithStatus(id)
      .then((result) => {
        if (cancelled) return;
        setFetchStatus(result.status);
        setFetchErrorKind(result.errorKind);
        setListing(result.listing);
        if (!result.listing) {
          setSelectedAccommodationId(null);
        }
        setLoading(false);
      })
      .catch(() => {
        if (cancelled) return;
        setListing(null);
        setFetchStatus('error');
        setFetchErrorKind('unknown');
        setSelectedAccommodationId(null);
        setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [id, retryNonce]);

  if (loading) return (
    <div className="max-w-7xl mx-auto px-4 md:px-8 py-8 animate-pulse">
      <div className="h-8 bg-gray-200 rounded w-1/3 mb-4"></div>
      <div className="h-4 bg-gray-200 rounded w-1/4 mb-6"></div>
      <div className="aspect-[21/9] bg-gray-200 rounded-xl mb-8"></div>
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-12">
        <div className="lg:col-span-2 space-y-4">
          <div className="h-4 bg-gray-200 rounded w-full"></div>
          <div className="h-4 bg-gray-200 rounded w-full"></div>
          <div className="h-4 bg-gray-200 rounded w-3/4"></div>
        </div>
        <div className="h-64 bg-gray-200 rounded-xl"></div>
      </div>
    </div>
  );

  if (!listing) {
    if (fetchStatus === 'permission_denied') {
      return (
        <div data-testid="listing-permission-denied" className="max-w-xl mx-auto px-4 py-24 text-center space-y-6">
          <div className="w-16 h-16 rounded-2xl bg-amber-100 text-amber-800 flex items-center justify-center mx-auto border-2 border-amber-300">
            <Lock size={30} className="text-amber-700" />
          </div>
          <div className="space-y-2">
            <div className="inline-flex items-center gap-1.5 px-3 py-1 bg-amber-100 text-amber-900 rounded-full text-xs font-bold border border-amber-300">
              <ShieldCheck size={14} />
              <span>Accommodation Restricted or Unpublished</span>
            </div>
            <h2 className="text-2xl sm:text-3xl font-extrabold text-gray-900 tracking-tight">
              Accommodation Currently Unavailable
            </h2>
            <p className="text-sm text-gray-600 max-w-md mx-auto leading-relaxed">
              This property is currently unpublished, awaiting host verification, or restricted from public viewing.
            </p>
          </div>
          <div className="flex flex-wrap items-center justify-center gap-3 pt-2">
            <Link
              to="/discover"
              className="inline-flex items-center gap-2 px-6 py-3 bg-[#009A60] hover:bg-[#008250] text-white text-sm font-bold rounded-xl transition-colors shadow-sm"
            >
              <span>Explore Verified MozBook Stays</span>
              <ArrowRight size={16} />
            </Link>
            {!user && (
              <button
                type="button"
                onClick={() => void login()}
                className="inline-flex items-center gap-2 px-5 py-3 bg-white border border-gray-300 hover:bg-gray-50 text-gray-800 text-sm font-bold rounded-xl transition-colors cursor-pointer"
              >
                <span>Host? Sign In to Preview</span>
              </button>
            )}
            <button
              type="button"
              onClick={() => setRetryNonce((n) => n + 1)}
              className="inline-flex items-center gap-1.5 px-4 py-3 text-gray-600 hover:text-gray-900 text-sm font-semibold cursor-pointer"
            >
              <RefreshCw size={15} />
              <span>Retry</span>
            </button>
          </div>
        </div>
      );
    }

    if (fetchStatus === 'error') {
      const errorHeadline =
        fetchErrorKind === 'quota'
          ? 'Temporarily High Demand'
          : fetchErrorKind === 'network'
          ? 'Connection Issue'
          : 'Unable to Load Property';
      const errorDescription =
        fetchErrorKind === 'quota'
          ? 'We are experiencing high demand right now and could not load this property. Please wait a moment and try again.'
          : fetchErrorKind === 'network'
          ? 'We could not connect to load this property. Please check your internet connection and try again.'
          : 'We could not load this property page right now. Please try again in a moment.';

      return (
        <div data-testid="listing-fetch-error" className="max-w-xl mx-auto px-4 py-24 text-center space-y-6">
          <div className="w-16 h-16 rounded-2xl bg-rose-50 text-rose-600 flex items-center justify-center mx-auto border border-rose-200">
            <AlertCircle size={32} />
          </div>
          <div className="space-y-2">
            <h2 className="text-2xl sm:text-3xl font-extrabold text-gray-900 tracking-tight">
              {errorHeadline}
            </h2>
            <p className="text-sm text-gray-600 max-w-md mx-auto leading-relaxed">
              {errorDescription}
            </p>
          </div>
          <div className="flex flex-wrap items-center justify-center gap-3 pt-2">
            <button
              type="button"
              onClick={() => setRetryNonce((n) => n + 1)}
              className="inline-flex items-center gap-2 px-6 py-3 bg-[#009A60] hover:bg-[#008250] text-white text-sm font-bold rounded-xl transition-colors shadow-sm cursor-pointer"
            >
              <RefreshCw size={16} />
              <span>Try Again</span>
            </button>
            <Link
              to="/discover"
              className="inline-flex items-center gap-2 px-5 py-3 bg-white border border-gray-300 hover:bg-gray-50 text-gray-800 text-sm font-bold rounded-xl transition-colors"
            >
              <span>Browse Stays</span>
            </Link>
          </div>
        </div>
      );
    }

    return (
      <div data-testid="listing-not-found" className="flex flex-col justify-center items-center h-[60vh] gap-4 px-4 text-center">
        <h2 className="text-2xl font-bold text-gray-900">Listing not found</h2>
        <p className="text-sm text-gray-500 max-w-md">
          This accommodation may have been removed or the link is no longer active.
        </p>
        <div className="flex items-center gap-3">
          <button onClick={() => navigate('/')} className="px-6 py-2.5 bg-[#009A60] hover:bg-[#008250] text-white font-semibold rounded-xl transition-colors cursor-pointer">
            Go back home
          </button>
          <Link to="/discover" className="px-5 py-2.5 border border-gray-300 text-gray-700 font-semibold rounded-xl hover:bg-gray-50 transition-colors">
            Explore Discover
          </Link>
        </div>
      </div>
    );
  }

  const isListingOwner = Boolean(
    user && listing.hostId && user.uid === listing.hostId
  );

  const canPreviewUnpublished = Boolean(
    isListingOwner || isAdmin
  );

  const isUnpublished = Boolean(
    listing.status && listing.status !== 'published'
  );
  const isRestrictedStatus =
    listing.status === 'rejected' ||
    listing.status === 'suspended' ||
    listing.status === 'archived' ||
    listing.status === 'paused';

  const isShowcaseListing = isShowcaseListingId(listing.id);
  const configuredMinNights = getConfiguredMinNights(listing.minNights);
  const effectiveAvailabilityWindow = getEffectiveListingAvailabilityWindow(listing);

  // Requirement 3: Keep listings hidden from public search, Discover, and guest-facing accommodation pages until approval
  if (isUnpublished && !canPreviewUnpublished) {
    return (
      <div data-testid="listing-unpublished-blocked" className="max-w-xl mx-auto px-4 py-24 text-center space-y-6">
        <div className="w-16 h-16 rounded-2xl bg-amber-100 text-amber-800 flex items-center justify-center mx-auto border-2 border-amber-300">
          {isRestrictedStatus ? (
            <Lock size={30} className="text-amber-700" />
          ) : (
            <Clock size={32} className="text-amber-700" />
          )}
        </div>
        <div className="space-y-2">
          <div className="inline-flex items-center gap-1.5 px-3 py-1 bg-amber-100 text-amber-900 rounded-full text-xs font-bold border border-amber-300">
            <ShieldCheck size={14} />
            <span>{isRestrictedStatus ? 'Listing Currently Restricted' : 'Listing Awaiting Approval'}</span>
          </div>
          <h2 className="text-2xl sm:text-3xl font-extrabold text-gray-900 tracking-tight">
            {isRestrictedStatus ? 'Accommodation Currently Unavailable' : 'Accommodation Currently Unpublished'}
          </h2>
          <p className="text-sm text-gray-600 max-w-md mx-auto leading-relaxed">
            {isRestrictedStatus
              ? 'This property is currently inactive or restricted and is not accepting public reservations at this time.'
              : 'This property is currently awaiting host verification review by MozBook Operations and is not open for public viewing or booking. Once verified, it will be published and available to reserve.'}
          </p>
        </div>
        <div className="pt-2">
          <Link
            to="/discover"
            className="inline-flex items-center gap-2 px-6 py-3 bg-[#009A60] hover:bg-[#008250] text-white text-sm font-bold rounded-xl transition-colors shadow-sm"
          >
            <span>Explore Verified MozBook Stays</span>
            <ArrowRight size={16} />
          </Link>
        </div>
      </div>
    );
  }

  // Normalize gallery across deduplicated (imageIndex + images[]) and legacy (labeledImages[].url / images[]) structures
  const normalizedGallery = normalizeListingGallery(listing);
  const mainPhoto = normalizedGallery[0] || null;
  const galleryPhotos = normalizedGallery.slice(1, 5);

  const residenceType = listing.residenceType || 'beachfront residence';
  const TypeIcon = TYPE_ICONS[residenceType] || HomeIcon;

  const handleShare = () => {
    navigator.clipboard?.writeText(window.location.href);
    setCopiedShare(true);
    setTimeout(() => setCopiedShare(false), 2000);
  };

  const amenities = Array.isArray(listing.amenities) ? listing.amenities : [];
  const hasGenuineRating = typeof listing.rating === 'number' && listing.rating > 0;
  const capacityParts: string[] = [];
  if (typeof listing.maxGuests === 'number' && listing.maxGuests > 0) {
    capacityParts.push(`${listing.maxGuests} ${listing.maxGuests === 1 ? 'guest' : 'guests'}`);
  }
  if (typeof listing.bedrooms === 'number' && listing.bedrooms > 0) {
    capacityParts.push(`${listing.bedrooms} ${listing.bedrooms === 1 ? 'bedroom' : 'bedrooms'}`);
  }
  if (typeof listing.beds === 'number' && listing.beds > 0) {
    capacityParts.push(`${listing.beds} ${listing.beds === 1 ? 'bed' : 'beds'}`);
  }
  if (typeof listing.bathrooms === 'number' && listing.bathrooms > 0) {
    capacityParts.push(`${listing.bathrooms} ${listing.bathrooms === 1 ? 'bath' : 'baths'}`);
  }
  const linkedGroupId = searchParams.get('groupId') || searchParams.get('travelGroupId');
  const activeAccommodations = Array.isArray(listing.accommodations)
    ? listing.accommodations.filter((acc) => acc && acc.active !== false)
    : [];
  const selectedAccommodation = activeAccommodations.length > 0
    ? activeAccommodations.find((acc) => acc.id === selectedAccommodationId) || activeAccommodations[0]
    : null;
  const activePricingSource = selectedAccommodation
    ? { price: selectedAccommodation.price, specialOffer: selectedAccommodation.specialOffer }
    : { price: listing.price, specialOffer: listing.specialOffer };
  const activeOfferPricing = getEffectiveListingOfferPrice(activePricingSource);
  const activeBadgeLabel = formatPromotionBadgeLabel(activeOfferPricing.evaluation);

  return (
    <main className="max-w-7xl mx-auto px-4 md:px-8 py-8 pb-32 md:pb-36">
      {/* Requirement 3 & 4: Unpublished Preview Banner for Host / Admin */}
      {isUnpublished && (
        <div className="mb-6 p-4 sm:p-5 bg-amber-50 border-2 border-amber-300 rounded-2xl flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4 shadow-sm animate-fade-in">
          <div className="flex items-start gap-3.5">
            <div className="w-10 h-10 rounded-xl bg-amber-100 text-amber-800 flex items-center justify-center shrink-0 mt-0.5 border border-amber-300">
              <Clock size={20} className="text-amber-700" />
            </div>
            <div>
              <div className="inline-flex items-center gap-1.5 px-2.5 py-0.5 bg-amber-200 text-amber-900 rounded-md text-[10px] font-black uppercase tracking-wider mb-1">
                <ShieldCheck size={12} />
                <span>Approval Pending · Host Unpublished Preview</span>
              </div>
              <h3 className="text-sm sm:text-base font-bold text-gray-950">
                This accommodation is unpublished and awaiting host verification approval.
              </h3>
              <p className="text-xs text-amber-950/80 mt-0.5 leading-relaxed max-w-2xl">
                As the property host, you can preview this listing. It is currently hidden from public search and cannot be booked by travelers until your documents are approved by the MozBook Operations team. Once approved, this listing will be published automatically.
              </p>
            </div>
          </div>
          {isListingOwner ? (
            <Link
              to={`/host/edit/${listing.id}`}
              className="shrink-0 px-4 py-2 bg-amber-200 hover:bg-amber-300 text-amber-950 text-xs font-bold rounded-xl transition-colors border border-amber-400/50 shadow-2xs"
            >
              Edit Property
            </Link>
          ) : isAdmin ? (
            <Link
              to="/admin/properties"
              className="shrink-0 px-4 py-2 bg-slate-900 hover:bg-black text-white text-xs font-bold rounded-xl transition-colors shadow-2xs"
            >
              Open Admin Console
            </Link>
          ) : null}
        </div>
      )}

      {/* Linked Travel Group Banner */}
      {linkedGroupId && (
        <div className="mb-4 bg-emerald-50 border border-emerald-200 rounded-2xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs">
          <div className="flex items-center gap-2.5">
            <span className="w-2.5 h-2.5 rounded-full bg-emerald-500 animate-pulse" />
            <div>
              <span className="font-bold text-emerald-900 block">
                Planning a trip
              </span>
              <span className="text-emerald-700">
                Add this stay to your trip plan, or reserve it now. Either way it appears in your shared trip.
              </span>
            </div>
          </div>
          <Link
            to={`/travel-companion/group/${linkedGroupId}?tab=itinerary`}
            className="text-emerald-800 font-bold hover:underline shrink-0"
          >
            ← Back to trip plan
          </Link>
        </div>
      )}

      {/* Back button */}
      <Link to={withTravelGroup('/', `?${searchParams}`)} className="inline-flex items-center gap-1 text-sm font-semibold text-gray-600 hover:text-gray-900 mb-4 transition-colors">
        <ChevronLeft size={18} />
        <span>Back to listings</span>
      </Link>

      {/* Header */}
      <div className="mb-6">
        <div className="flex flex-wrap items-center gap-2 mb-2">
          <span className="inline-flex items-center gap-1.5 px-3 py-1 bg-[#e6f7f0] border border-[#a4e4c7] text-[#009A60] text-xs font-bold rounded-full capitalize">
            <TypeIcon size={14} />
            {residenceType}
          </span>
          {listing.city && listing.province && (
            <span className="inline-flex items-center gap-1 px-3 py-1 bg-gray-100 text-gray-700 text-xs font-semibold rounded-full">
              <MapPin size={12} className="text-gray-500" />
              {listing.city}, {listing.province}
            </span>
          )}
          {listing.isHostVerified && (
            <span className="inline-flex items-center gap-1 px-3 py-1 bg-[#e6f7f0] text-[#009A60] border border-[#a4e4c7] text-xs font-bold rounded-full">
              <ShieldCheck size={13} className="text-[#009A60]" />
              Verified Host
            </span>
          )}
        </div>

        <h1 className="text-2xl md:text-3xl font-bold text-gray-900 mb-2">{listing.title}</h1>
        
        <div className="flex flex-wrap items-center justify-between gap-4 text-sm">
          <div className="flex items-center gap-3 font-semibold text-gray-800">
            {hasGenuineRating && (
              <>
                <div className="flex items-center gap-1">
                  <Star size={16} className="text-amber-500 fill-amber-500" />
                  <span>{listing.rating.toFixed(1)}</span>
                </div>
                <span className="text-gray-400">·</span>
              </>
            )}
            <span className="underline">{listing.location}</span>
          </div>

          <div className="flex items-center gap-3">
            {isListingOwner && (
              <Link
                to={`/host/edit/${listing.id}`}
                className="flex items-center gap-1.5 text-xs sm:text-sm font-semibold bg-gray-900 hover:bg-black text-white px-3 py-1.5 rounded-lg transition-colors shadow-2xs"
              >
                <Edit3 size={14} />
                <span>Edit Listing & Offers</span>
              </Link>
            )}
            {!isListingOwner && isAdmin && (
              <Link
                to="/admin/properties"
                className="flex items-center gap-1.5 text-xs sm:text-sm font-semibold bg-emerald-50 hover:bg-emerald-100 text-emerald-900 border border-emerald-200 px-3 py-1.5 rounded-lg transition-colors shadow-2xs"
              >
                <ShieldCheck size={14} />
                <span>Manage in Admin Console</span>
              </Link>
            )}
            <button 
              onClick={handleShare}
              className="flex items-center gap-1.5 text-xs sm:text-sm font-semibold hover:bg-gray-100 px-3 py-1.5 rounded-lg border border-gray-200 transition-colors"
            >
              <Share size={15} />
              <span>{copiedShare ? 'Copied Link!' : 'Share'}</span>
            </button>
            <button 
              onClick={() => setIsSaved(!isSaved)}
              className={`flex items-center gap-1.5 text-xs sm:text-sm font-semibold hover:bg-gray-100 px-3 py-1.5 rounded-lg border border-gray-200 transition-colors ${
                isSaved ? 'text-[#009A60]' : 'text-gray-700'
              }`}
            >
              <Heart size={15} fill={isSaved ? 'currentColor' : 'none'} />
              <span>{isSaved ? 'Saved' : 'Save'}</span>
            </button>
          </div>
        </div>
      </div>

      {/* Active Special Offer Callout Banner if Available */}
      {activeOfferPricing.hasActiveOffer && (
        <div className="mb-6 p-4.5 bg-gradient-to-r from-emerald-600 via-teal-600 to-emerald-700 text-white rounded-2xl shadow-md flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div className="flex items-center gap-3.5">
            <div className="p-2.5 bg-white/20 rounded-xl shadow-xs shrink-0">
              <Sparkles size={22} className="text-amber-300" />
            </div>
            <div>
              <div className="flex items-center gap-2 flex-wrap">
                <span className="font-extrabold text-base md:text-lg">
                  {activeOfferPricing.offerName || (activeOfferPricing.seasonalTag ? `${activeOfferPricing.seasonalTag} Special` : 'Special Promotional Offer')}
                </span>
                {activeBadgeLabel && (
                  <span className="px-2.5 py-0.5 bg-amber-400 text-gray-900 rounded-md font-black text-xs uppercase tracking-wide">
                    {activeBadgeLabel}
                  </span>
                )}
                {activeOfferPricing.seasonalTag && activeBadgeLabel !== activeOfferPricing.seasonalTag && (
                  <span className="px-2 py-0.5 bg-white/20 text-white rounded text-[11px] font-bold">
                    {activeOfferPricing.seasonalTag}
                  </span>
                )}
              </div>
              <p className="text-xs text-emerald-100 mt-1">
                {selectedAccommodation ? `${selectedAccommodation.name} · ` : ''}
                {formatOfferDateRange(activeOfferPricing.evaluation.startDate, activeOfferPricing.evaluation.endDate)}
              </p>
            </div>
          </div>

          <div className="sm:text-right shrink-0">
            <div className="flex items-baseline sm:justify-end gap-2">
              <span className="line-through text-emerald-200 text-sm font-medium">
                MZN {(activeOfferPricing.originalPrice ?? 0).toLocaleString()}
              </span>
              <span className="text-2xl md:text-3xl font-black text-white">
                MZN {(activeOfferPricing.currentPrice ?? 0).toLocaleString()}
              </span>
              <span className="text-xs text-emerald-100">/ night</span>
            </div>
            <span className="text-[11px] text-amber-200 font-bold block mt-0.5">
              Limited time promotional rate
            </span>
          </div>
        </div>
      )}

      {/* Image Gallery with Labeled Photos */}
      {(() => {
        const mainVariantBroken = Boolean(failedImageKeys['main-variant']);
        const mainBroken = Boolean(failedImageKeys['main-broken']);
        const mainResolvedVariant = mainPhoto ? resolveListingImageUrl(mainPhoto, 'gallery') : '';
        const mainSrc = mainPhoto
          ? mainVariantBroken
            ? mainPhoto.url
            : (mainResolvedVariant || mainPhoto.url)
          : '';
        const mainSrcSet =
          mainPhoto && !mainVariantBroken ? buildImageSrcSet(mainPhoto.variants) : undefined;
        const showMainPhoto = Boolean(mainPhoto && mainSrc && !mainBroken);

        return (
          <div className="grid grid-cols-1 md:grid-cols-4 gap-2 rounded-2xl overflow-hidden aspect-[16/9] md:aspect-[21/9] mb-10 shadow-xs border border-gray-100">
            <div className={`${galleryPhotos.length > 0 ? 'md:col-span-2' : 'col-span-4'} h-full relative group`}>
              {showMainPhoto && mainPhoto ? (
                <>
                  <img 
                    src={mainSrc}
                    srcSet={mainSrcSet}
                    sizes={
                      mainSrcSet
                        ? galleryPhotos.length > 0
                          ? '(max-width: 768px) 100vw, 50vw'
                          : '100vw'
                        : undefined
                    }
                    alt={mainPhoto.label || listing.title}
                    decoding="async"
                    className="w-full h-full object-cover hover:brightness-95 transition-all" 
                    referrerPolicy="no-referrer"
                    onError={() => {
                      if (!mainVariantBroken && mainResolvedVariant && mainPhoto.url && mainResolvedVariant !== mainPhoto.url) {
                        setFailedImageKeys((prev) => ({ ...prev, 'main-variant': true }));
                      } else {
                        setFailedImageKeys((prev) => ({ ...prev, 'main-broken': true }));
                      }
                    }}
                  />
                  {mainPhoto.label && (
                    <span className="absolute bottom-3 left-3 bg-black/75 text-white text-xs font-semibold px-2.5 py-1 rounded-md backdrop-blur-xs">
                      {mainPhoto.label}
                    </span>
                  )}
                </>
              ) : (
                <div className="w-full h-full flex flex-col items-center justify-center bg-gradient-to-br from-emerald-50 to-gray-100 text-gray-500">
                  <HomeIcon size={36} className="text-[#009A60]/40 mb-2" />
                  <span className="text-xs font-semibold">No property photos uploaded yet</span>
                </div>
              )}
            </div>

            {galleryPhotos.length > 0 && (
              <div className="hidden md:grid grid-cols-2 grid-rows-2 col-span-2 gap-2 h-full">
                {galleryPhotos.map((photo, i) => {
                  const variantKey = `gallery-${i}-variant`;
                  const brokenKey = `gallery-${i}-broken`;
                  const variantBroken = Boolean(failedImageKeys[variantKey]);
                  const photoBroken = Boolean(failedImageKeys[brokenKey]);
                  const resolvedPhotoSrc = resolveListingImageUrl(photo, 'gallery');
                  const photoSrc = variantBroken ? photo.url : (resolvedPhotoSrc || photo.url);
                  const photoSrcSet = !variantBroken ? buildImageSrcSet(photo.variants) : undefined;

                  return (
                    <div key={i} className="relative group h-full bg-gray-100">
                      {photoSrc && !photoBroken ? (
                        <img 
                          src={photoSrc}
                          srcSet={photoSrcSet}
                          sizes={photoSrcSet ? '(max-width: 768px) 100vw, 25vw' : undefined}
                          alt={photo.label || `${listing.title} photo ${i + 2}`}
                          loading="lazy"
                          decoding="async"
                          className="w-full h-full object-cover hover:brightness-95 transition-all" 
                          referrerPolicy="no-referrer"
                          onError={() => {
                            if (!variantBroken && resolvedPhotoSrc && photo.url && resolvedPhotoSrc !== photo.url) {
                              setFailedImageKeys((prev) => ({ ...prev, [variantKey]: true }));
                            } else {
                              setFailedImageKeys((prev) => ({ ...prev, [brokenKey]: true }));
                            }
                          }}
                        />
                      ) : (
                        <div className="w-full h-full flex items-center justify-center bg-gradient-to-br from-emerald-50 to-gray-100 text-gray-400">
                          <HomeIcon size={24} className="text-[#009A60]/40" />
                        </div>
                      )}
                      {photo.label && (
                        <span className="absolute bottom-2 left-2 bg-black/75 text-white text-[11px] font-semibold px-2 py-0.5 rounded-md backdrop-blur-xs">
                          {photo.label}
                        </span>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        );
      })()}

      {/* Main Content Grid */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-12">
        {/* Left Column */}
        <div className="lg:col-span-2 space-y-8">
          {/* Host & Property Info */}
          <div className="flex justify-between items-center pb-6 border-b border-gray-200">
            <div>
              <h2 className="text-xl font-bold text-gray-900 capitalize">
                Entire {residenceType} hosted by {listing.hostName || 'Mozbook Host'}
              </h2>
              <div className="flex flex-wrap items-center gap-2 text-gray-500 text-sm mt-1">
                {capacityParts.length > 0 && (
                  <span>{capacityParts.join(' · ')}</span>
                )}
                {listing.isHostVerified && (
                  <>
                    {capacityParts.length > 0 && <span>·</span>}
                    <span className="text-emerald-700 font-semibold flex items-center gap-1">
                      <ShieldCheck size={14} /> ID Verified Host
                    </span>
                  </>
                )}
              </div>
            </div>

            <div className="flex items-center gap-3 shrink-0">
              <Link
                to={`/messages?hostId=${listing.hostId || 'mozbook_host'}&listingId=${listing.id}&title=${encodeURIComponent(listing.title)}&hostName=${encodeURIComponent(listing.hostName || 'MozBook Host')}`}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 border border-gray-300 hover:border-[#009A60] rounded-xl text-xs sm:text-sm font-semibold text-gray-800 hover:text-[#009A60] hover:bg-[#e6f7f0] transition-colors cursor-pointer shrink-0 shadow-2xs"
                title="Message host directly"
              >
                <MessageCircle size={15} className="text-[#009A60]" />
                <span>Contact Host</span>
              </Link>
              <div className="w-14 h-14 bg-gray-200 rounded-full overflow-hidden shrink-0 border-2 border-white shadow-sm">
                {listing.hostPhoto && !hostPhotoFailed ? (
                  <img
                    src={listing.hostPhoto}
                    alt=""
                    className="w-full h-full object-cover"
                    referrerPolicy="no-referrer"
                    onError={() => setHostPhotoFailed(true)}
                  />
                ) : (
                  <div className="w-full h-full bg-[#009A60] text-white flex items-center justify-center font-bold text-lg">
                    {(listing.hostName || 'M').charAt(0).toUpperCase()}
                  </div>
                )}
              </div>
            </div>
          </div>
          {/* Highlights & Features */}
          <div className="pb-6 border-b border-gray-200 space-y-5">
            <div className="flex gap-4">
              <div className="p-2.5 bg-[#e6f7f0] text-[#009A60] rounded-xl shrink-0 h-fit">
                <MapPin size={22} />
              </div>
              <div>
                <h3 className="font-bold text-gray-900 text-base">Verified GPS Location</h3>
                <p className="text-gray-500 text-sm mt-0.5">
                  Located in {listing.city || 'Mozambique'}, {listing.province || ''}
                  {listing.coordinates ? ` (Lat: ${listing.coordinates.lat.toFixed(4)}, Lng: ${listing.coordinates.lng.toFixed(4)})` : ''}
                </p>
              </div>
            </div>

            <div className="flex gap-4">
              <div className="p-2.5 bg-emerald-50 text-emerald-600 rounded-xl shrink-0 h-fit">
                <CalendarIcon size={22} />
              </div>
              <div>
                <h3 className="font-bold text-gray-900 text-base">Available Booking Window</h3>
                <p className="text-gray-500 text-sm mt-0.5">
                  {effectiveAvailabilityWindow
                    ? `Open for reservations from ${effectiveAvailabilityWindow.start} to ${effectiveAvailabilityWindow.end}`
                    : 'Flexible dates available year-round'}
                </p>
              </div>
            </div>

            <div className="flex gap-4">
              <div className="p-2.5 bg-indigo-50 text-indigo-600 rounded-xl shrink-0 h-fit">
                <Moon size={22} />
              </div>
              <div>
                <h3 className="font-bold text-gray-900 text-base">Minimum Stay Policy</h3>
                <p className="text-gray-500 text-sm mt-0.5">
                  {configuredMinNights !== null ? (
                    <>
                      This host requires a minimum of{' '}
                      <span className="font-semibold text-gray-900">
                        {configuredMinNights} {configuredMinNights === 1 ? 'night' : 'nights'}
                      </span>{' '}
                      per reservation.
                    </>
                  ) : (
                    'No minimum stay requirement specified by the host.'
                  )}
                </p>
              </div>
            </div>

            <div className="flex gap-4">
              <div className="p-2.5 bg-sky-50 text-sky-600 rounded-xl shrink-0 h-fit">
                <Shield size={22} />
              </div>
              <div>
                <h3 className="font-bold text-gray-900 text-base">Mozbook Host & Guest Guarantee</h3>
                <p className="text-gray-500 text-sm mt-0.5">
                  Protected with verified check-in, 24/7 guest support, and safe escrow payouts.
                </p>
              </div>
            </div>
          </div>

          {/* Description */}
          <div className="pb-6 border-b border-gray-200">
            <h3 className="text-lg font-bold text-gray-900 mb-3">About this residence</h3>
            <p className="text-gray-700 leading-relaxed whitespace-pre-line text-sm md:text-base">
              {listing.description}
            </p>
          </div>

          {/* Lodge Accommodations & Chalets Breakdown (Only if listing has active accommodations) */}
          {activeAccommodations.length > 0 && (
            <div className="pb-8 border-b border-gray-200 space-y-5">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                <div>
                  <div className="flex items-center gap-2">
                    <span className="text-xs font-bold text-[#009A60] uppercase tracking-wider">
                      {listing.residenceType === 'lodge' ? 'Lodge Accommodation Types' : 'Accommodation Units & Room Types'}
                    </span>
                    <span className="px-2 py-0.5 bg-amber-50 text-amber-800 border border-amber-200 rounded text-[11px] font-bold">
                      {listing.totalLodgeUnits || activeAccommodations.reduce((sum, a) => sum + (Number(a.units) || 0), 0)} Total Units
                    </span>
                  </div>
                  <h3 className="text-xl font-bold text-gray-900 mt-1">
                    {listing.residenceType === 'lodge' ? 'Available Rooms & Chalets' : 'Available Units & Stays'}
                  </h3>
                  <p className="text-sm text-gray-500">
                    {listing.residenceType === 'lodge' 
                      ? 'Choose from standard rooms, private beachfront chalets, or family chalets at this lodge.' 
                      : 'Explore and select the unit type you would like to reserve at this property.'}
                  </p>
                </div>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                {activeAccommodations.map((acc) => {
                  const unitPromo = evaluatePromotion({
                    regularPrice: acc.price,
                    offer: acc.specialOffer,
                  });
                  const effectiveRate = unitPromo.effectivePrice;
                  const hasDeal = unitPromo.isActive;
                  const unitBadgeLabel = formatPromotionBadgeLabel(unitPromo);
                  const isSelectedUnit = selectedAccommodation?.id === acc.id;

                  return (
                    <div
                      key={acc.id}
                      className={`bg-white rounded-2xl border overflow-hidden shadow-2xs hover:shadow-xs transition-all flex flex-col justify-between ${
                        isSelectedUnit ? 'border-[#009A60] ring-2 ring-[#009A60]/20' : 'border-gray-200'
                      }`}
                    >
                      <div>
                        <div className="relative aspect-16/9 bg-gray-100 overflow-hidden">
                          {(() => {
                            const accPrimaryRaw = Array.isArray(acc.photos)
                              ? acc.photos.find((p) => typeof p === 'string' && p.trim().length > 0)?.trim() || ''
                              : '';
                            const accVariants =
                              ((acc as any).imageVariants as ImageVariantsMap | undefined) ||
                              ((acc as any).imageMetadata?.[0]?.variants as ImageVariantsMap | undefined);
                            const accResolved = resolveListingImageUrl(
                              {
                                url: accPrimaryRaw,
                                images: acc.photos,
                                imageVariants: accVariants,
                                imageMetadata: (acc as any).imageMetadata,
                              },
                              'card'
                            );
                            const accVariantKey = `unit-${acc.id}-variant`;
                            const accBrokenKey = `unit-${acc.id}-broken`;
                            const accVariantBroken = Boolean(failedImageKeys[accVariantKey]);
                            const accBroken = Boolean(failedImageKeys[accBrokenKey]);
                            const accSrc = accVariantBroken ? accPrimaryRaw : (accResolved || accPrimaryRaw);
                            const accSrcSet = !accVariantBroken ? buildImageSrcSet(accVariants) : undefined;

                            if (accSrc && !accBroken) {
                              return (
                                <img
                                  src={accSrc}
                                  srcSet={accSrcSet}
                                  sizes={accSrcSet ? '(max-width: 768px) 100vw, 50vw' : undefined}
                                  alt={acc.name}
                                  loading="lazy"
                                  decoding="async"
                                  className="w-full h-full object-cover"
                                  referrerPolicy="no-referrer"
                                  onError={() => {
                                    if (!accVariantBroken && accResolved && accPrimaryRaw && accResolved !== accPrimaryRaw) {
                                      setFailedImageKeys((prev) => ({ ...prev, [accVariantKey]: true }));
                                    } else {
                                      setFailedImageKeys((prev) => ({ ...prev, [accBrokenKey]: true }));
                                    }
                                  }}
                                />
                              );
                            }

                            return (
                              <div className="w-full h-full flex items-center justify-center text-gray-400">
                                <Bed size={28} />
                              </div>
                            );
                          })()}

                          <span className="absolute top-3 left-3 bg-black/75 backdrop-blur-xs text-white text-xs font-bold px-2.5 py-1 rounded-lg">
                            {acc.units} {acc.units === 1 ? 'unit available' : 'units available'}
                          </span>

                          {acc.canonicalUnitType && (
                            <span className="absolute bottom-3 left-3 bg-white/90 backdrop-blur-xs text-emerald-900 text-[10px] font-bold px-2 py-0.5 rounded shadow-2xs border border-emerald-200 uppercase">
                              {acc.canonicalUnitType.replace('_', ' ')}
                            </span>
                          )}

                          {hasDeal && (
                            <span className="absolute top-3 right-3 bg-rose-600 text-white text-[11px] font-bold px-2.5 py-0.5 rounded-full shadow-sm flex items-center gap-1">
                              <Tag size={11} />
                              <span>{unitPromo.offerName || unitBadgeLabel || 'Special'}</span>
                              {unitPromo.offerName && unitBadgeLabel && <span>({unitBadgeLabel})</span>}
                            </span>
                          )}
                        </div>

                        <div className="p-4 space-y-2.5">
                          <div className="flex items-start justify-between gap-2">
                            <div>
                              <h4 className="text-base font-bold text-gray-900">{acc.name}</h4>
                              <div className="flex items-center gap-2 text-xs text-gray-500 mt-0.5">
                                <span className="flex items-center gap-1">
                                  <Users size={12} className="text-gray-400" />
                                  <span>Up to {acc.maxGuests} guests</span>
                                </span>
                                <span>•</span>
                                <span>{acc.adults} adults{acc.children > 0 ? `, ${acc.children} children` : ''}</span>
                              </div>
                            </div>

                            <div className="text-right shrink-0">
                              {hasDeal ? (
                                <div>
                                  <span className="line-through text-gray-400 text-xs block">
                                    MZN {(acc.price ?? 0).toLocaleString()}
                                  </span>
                                  <span className="text-base font-black text-[#009A60]">
                                    MZN {(effectiveRate ?? 0).toLocaleString()}
                                  </span>
                                  <span className="text-[10px] text-gray-500"> / night</span>
                                </div>
                              ) : (
                                <div>
                                  <span className="text-base font-black text-gray-900">
                                    MZN {(acc.price ?? 0).toLocaleString()}
                                  </span>
                                  <span className="text-[10px] text-gray-500"> / night</span>
                                </div>
                              )}
                            </div>
                          </div>

                          {acc.description && (
                            <p className="text-xs text-gray-600 leading-relaxed line-clamp-2">
                              {acc.description}
                            </p>
                          )}

                          {acc.amenities && acc.amenities.length > 0 && (
                            <div className="flex flex-wrap gap-1.5 pt-1">
                              {acc.amenities.slice(0, 5).map((aid) => {
                                const def = LODGE_AMENITIES.find(a => a.id === aid);
                                return (
                                  <span
                                    key={aid}
                                    className="px-2 py-0.5 bg-gray-100 text-gray-700 rounded-md text-[11px] font-medium"
                                  >
                                    {def ? def.label : aid}
                                  </span>
                                );
                              })}
                            </div>
                          )}
                        </div>
                      </div>

                      <div className="px-4 py-3 bg-gray-50/70 border-t border-gray-100 flex items-center justify-between">
                        <span className="text-xs font-semibold text-gray-600">
                          {isSelectedUnit ? 'Selected for reservation' : 'Select this unit'}
                        </span>
                        <button
                          type="button"
                          onClick={() => {
                            setSelectedAccommodationId(acc.id);
                            setBookingError(null);
                          }}
                          className={`px-3.5 py-1.5 rounded-lg text-xs font-bold transition-colors cursor-pointer ${
                            isSelectedUnit
                              ? 'bg-[#009A60] text-white'
                              : 'bg-white border border-gray-300 text-gray-800 hover:border-[#009A60] hover:text-[#009A60]'
                          }`}
                        >
                          {isSelectedUnit ? 'Selected' : 'Select Unit'}
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {/* Amenities Section */}
          {amenities.length > 0 && (
          <div className="pb-6 border-b border-gray-200 space-y-4">
            <div>
              <h3 className="text-xl font-bold text-gray-900">What this residence offers</h3>
              <p className="text-sm text-gray-500">
                Selected amenities and conveniences provided for your comfort.
              </p>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1">
              {amenities.map((amenityId) => {
                const def = AMENITIES_LIST.find(a => a.id === amenityId) || {
                  id: amenityId,
                  label: amenityId.replace('_', ' ').replace(/\b\w/g, c => c.toUpperCase()),
                  iconName: 'Check',
                  description: 'Included in residence'
                };
                const Icon = getAmenityIcon(def.iconName);

                return (
                  <div
                    key={amenityId}
                    className="p-3.5 bg-gray-50 rounded-xl border border-gray-200 flex items-center gap-3"
                  >
                    <div className="p-2 bg-white rounded-lg border border-gray-200 text-gray-800 shadow-2xs shrink-0">
                      <Icon size={18} />
                    </div>
                    <div>
                      <h4 className="font-semibold text-gray-900 text-sm">{def.label}</h4>
                      <p className="text-xs text-gray-500">{def.description}</p>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
          )}

          {/* Location on GPS & Map */}
          <div className="space-y-4">
            <div>
              <h3 className="text-xl font-bold text-gray-900">Where you'll be</h3>
              <p className="text-sm text-gray-600 font-medium mt-1">
                {listing.addressDetails 
                  ? formatPhysicalAddress(listing.addressDetails) 
                  : (listing.location || `${listing.city || ''}, ${listing.province || ''}`)}
              </p>
              {listing.directionsLandmark && (
                <p className="text-xs text-gray-500 mt-1 italic flex items-center gap-1.5">
                  <span className="font-semibold not-italic text-gray-700">Landmark & Directions:</span> {listing.directionsLandmark}
                </p>
              )}
            </div>

            {listing.coordinates && (
              <div className="p-4 bg-gray-50 rounded-xl border border-gray-200 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3">
                <div className="flex items-center gap-3">
                  <div className="p-2.5 bg-[#009A60] text-white rounded-xl">
                    <MapPin size={20} />
                  </div>
                  <div>
                    <span className="text-xs font-semibold text-gray-500 uppercase tracking-wider">
                      Precise GPS Coordinates
                    </span>
                    <p className="font-mono text-sm font-semibold text-gray-900">
                      Latitude: {listing.coordinates.lat.toFixed(5)}, Longitude: {listing.coordinates.lng.toFixed(5)}
                    </p>
                  </div>
                </div>

                <a
                  href={`https://www.google.com/maps/search/?api=1&query=${listing.coordinates.lat},${listing.coordinates.lng}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="px-4 py-2 bg-white border border-gray-300 text-gray-800 text-xs font-semibold rounded-lg hover:bg-gray-100 transition-colors inline-flex items-center gap-1.5 shadow-2xs shrink-0"
                >
                  <span>Open in Google Maps</span>
                  <ExternalLink size={13} />
                </a>
              </div>
            )}
          </div>
        </div>

        {/* Right Column - Booking Card */}
        <div className="relative">
          <div className="sticky top-28 border border-gray-200 rounded-2xl p-6 shadow-xl bg-white space-y-5">
            {(() => {
              const hasDeal = activeOfferPricing.hasActiveOffer;
              const regularNightlyRate = activeOfferPricing.originalPrice;
              const effectiveNightlyRate = activeOfferPricing.currentPrice;
              
              const todayMaputo = getTodayInMaputoIso();
              const dateRangeValidation = validateBookingDateRange({
                checkInDate,
                checkOutDate,
                minNights: listing.minNights,
                availableFrom: listing.availableFrom,
                availableTo: listing.availableTo,
                hasConfiguredBookingWindow: listing.hasConfiguredBookingWindow,
              });
              const stayValidation = (dateRangeValidation.valid && checkInDate && checkOutDate)
                ? validateStayMinimumDuration({
                    checkInDate,
                    checkOutDate,
                    minNights: listing.minNights,
                  })
                : dateRangeValidation;
              const stayNights = stayValidation.nights;
              const hasActiveConfiguredWindow = Boolean(listing.hasConfiguredBookingWindow === true && effectiveAvailabilityWindow);
              const baseStartForMinCheckout = checkInDate || (hasActiveConfiguredWindow && effectiveAvailabilityWindow ? effectiveAvailabilityWindow.start : todayMaputo);
              const minCheckoutDate = addDaysToIsoDate(
                baseStartForMinCheckout,
                configuredMinNights ?? 1
              );
              const stayPriceBreakdown = calculateCustomerStayPriceBreakdown({
                nightlyRate: effectiveNightlyRate,
                nights: stayNights,
                adults,
                children,
                listing,
              });
              const cleaningFee = stayPriceBreakdown.cleaningFee;
              const serviceFee = stayPriceBreakdown.serviceFee;
              const bedAndBreakfastPerNight = stayPriceBreakdown.bedAndBreakfastPerNight;
              const bedAndBreakfastFee = stayPriceBreakdown.bedAndBreakfastFee;
              const totalAmount = stayPriceBreakdown.totalPayable;

              const handleReserveStay = async () => {
                if (isShowcaseListing) {
                  setBookingError('Showcase Property — Reservations Unavailable. Demonstration listings cannot be reserved.');
                  return;
                }
                if (!stayValidation.valid) {
                  setBookingError(stayValidation.error || 'Please select valid check-in and checkout dates.');
                  return;
                }
                if (isSubmitting) return;
                setBookingError(null);

                let currentUser = user;
                if (!currentUser) {
                  try {
                    await login();
                    currentUser = auth.currentUser;
                  } catch (authErr) {
                    console.warn('Authentication cancelled or failed:', authErr);
                    return;
                  }
                }

                if (!currentUser) return;

                setIsSubmitting(true);
                try {
                  const newBooking = await createStayBooking({
                    listingId: listing.id,
                    listingTitle: listing.title,
                    listingCity: listing.city,
                    listingLocation: listing.location,
                    listingImage: mainPhoto?.url || listing.images?.[0] || '',
                    hostId: listing.hostId,
                    userId: currentUser.uid,
                    customerName: currentUser.displayName || 'Guest Traveler',
                    customerEmail: currentUser.email || '',
                    customerPhone: currentUser.phoneNumber || '',
                    startDate: checkInDate,
                    endDate: checkOutDate,
                    checkInDate,
                    checkOutDate,
                    nights: stayNights,
                    nightlyRate: effectiveNightlyRate,
                    adults,
                    children,
                    totalGuests: adults + children,
                    cleaningFee,
                    serviceFee,
                    bedAndBreakfastPerNight,
                    bedAndBreakfastFee,
                    totalAmount,
                    currency: 'MZN',
                    accommodationId: selectedAccommodation?.id,
                    accommodationName: selectedAccommodation?.name,
                    travelGroupId: searchParams.get('groupId') || searchParams.get('travelGroupId') || undefined
                  });

                  const linkedGid = searchParams.get('groupId') || searchParams.get('travelGroupId');
                  if (linkedGid) {
                    try {
                      await travelGroupService.linkBookingToGroup(
                        linkedGid,
                        {
                          bookingId: newBooking.id,
                          bookingCategory: 'stay',
                          bookingRef: newBooking.bookingRef,
                          title: newBooking.listingTitle || listing.title,
                          city: newBooking.listingCity || listing.city,
                          location: newBooking.listingLocation || listing.location,
                          image: newBooking.listingImage || mainPhoto?.url || listing.images?.[0],
                          dateOrStartDate: newBooking.checkInDate || newBooking.startDate,
                          endDate: newBooking.checkOutDate || newBooking.endDate,
                          totalAmount: newBooking.totalAmount,
                          currency: 'MZN',
                          status: newBooking.status,
                          paymentStatus: newBooking.paymentStatus,
                          fulfillmentStatus: newBooking.fulfillmentStatus,
                          itemId: listing.id,
                          planItemId: searchParams.get('planItemId')
                        },
                        {
                          uid: currentUser.uid,
                          displayName: currentUser.displayName,
                          email: currentUser.email
                        }
                      );
                    } catch (linkErr) {
                      console.warn('[ListingDetails] Could not link stay to travel group:', linkErr);
                    }
                  }

                  setCreatedBooking(newBooking);
                  setShowCheckoutModal(true);
                } catch (err: any) {
                  console.error('Failed to create stay booking:', err);
                  setBookingError(err.message || 'Failed to submit stay reservation. Please try again.');
                } finally {
                  setIsSubmitting(false);
                }
              };

              // If a reservation was just successfully created, display persistent confirmation
              if (createdBooking) {
                return (
                  <div className="space-y-4 animate-fade-in">
                    <div className="bg-[#e6f7f0] border-2 border-[#009A60] rounded-2xl p-5 space-y-3">
                      <div className="flex items-center gap-3">
                        <div className="w-10 h-10 rounded-xl bg-[#009A60] text-white flex items-center justify-center shrink-0">
                          <CheckCircle2 size={22} />
                        </div>
                        <div>
                          <span className="text-[10px] font-bold uppercase tracking-wider text-[#008250] block">
                            Reservation Requested · {createdBooking.bookingRef}
                          </span>
                          <h4 className="font-bold text-gray-900 text-sm">
                            {createdBooking.listingTitle}
                            {createdBooking.accommodationName ? ` — ${createdBooking.accommodationName}` : ''}
                          </h4>
                        </div>
                      </div>

                      <div className="bg-white/90 rounded-xl p-3 text-xs space-y-1.5 border border-emerald-100">
                        <div className="flex justify-between text-gray-600">
                          <span>Check-in:</span>
                          <span className="font-semibold text-gray-900">{createdBooking.checkInDate}</span>
                        </div>
                        <div className="flex justify-between text-gray-600">
                          <span>Checkout:</span>
                          <span className="font-semibold text-gray-900">{createdBooking.checkOutDate} ({createdBooking.nights} {createdBooking.nights === 1 ? 'night' : 'nights'})</span>
                        </div>
                        <div className="flex justify-between text-gray-600">
                          <span>Guests:</span>
                          <span className="font-semibold text-gray-900">{createdBooking.totalGuests} ({createdBooking.adults} Adults{createdBooking.children > 0 ? `, ${createdBooking.children} Children` : ''})</span>
                        </div>
                        {(createdBooking.cleaningFee ?? 0) > 0 && (
                          <div className="flex justify-between text-gray-600">
                            <span>Cleaning & hospitality fee:</span>
                            <span className="font-semibold text-gray-900">MZN {(createdBooking.cleaningFee ?? 0).toLocaleString()}</span>
                          </div>
                        )}
                        {(createdBooking.serviceFee ?? 0) > 0 && (
                          <div className="flex justify-between text-gray-600">
                            <span>Service fee:</span>
                            <span className="font-semibold text-gray-900">MZN {(createdBooking.serviceFee ?? 0).toLocaleString()}</span>
                          </div>
                        )}
                        {(createdBooking.bedAndBreakfastFee ?? 0) > 0 && (
                          <div className="flex justify-between text-gray-600">
                            <span>Bed & breakfast:</span>
                            <span className="font-semibold text-gray-900">MZN {(createdBooking.bedAndBreakfastFee ?? 0).toLocaleString()}</span>
                          </div>
                        )}
                        <div className="flex justify-between text-gray-600 pt-1 border-t border-gray-200 font-bold">
                          <span className="text-gray-900">Total Amount:</span>
                          <span className="text-[#008250]">MZN {createdBooking.totalAmount.toLocaleString()}</span>
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center gap-1.5 pt-1">
                        <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-amber-100 text-amber-800 border border-amber-200">
                          Booking: {createdBooking.status.toUpperCase()}
                        </span>
                        <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-gray-100 text-gray-700 border border-gray-200">
                          Payment: {createdBooking.paymentStatus.toUpperCase()}
                        </span>
                        <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-blue-50 text-blue-700 border border-blue-200">
                          Fulfillment: {createdBooking.fulfillmentStatus.toUpperCase()}
                        </span>
                      </div>

                      <p className="text-[11px] text-gray-600 leading-relaxed">
                        ✓ Your reservation is safely stored. Click below to authorize payment via PaySuite (M-Pesa, e-Mola, Card) and confirm your stay.
                      </p>

                      <div className="space-y-2 pt-1">
                        <button
                          type="button"
                          onClick={() => setShowCheckoutModal(true)}
                          className="w-full py-3 px-4 bg-[#009A60] hover:bg-[#008250] text-white font-bold rounded-xl text-xs flex items-center justify-center gap-1.5 shadow-sm cursor-pointer"
                        >
                          <CreditCard size={15} />
                          <span>Pay MZN {createdBooking.totalAmount.toLocaleString()} with PaySuite</span>
                        </button>

                        <div className="flex items-center gap-2">
                          <Link
                            to={`/booking/${createdBooking.id}/status?ref=${encodeURIComponent(createdBooking.bookingRef)}`}
                            className="flex-1 py-2 text-center bg-gray-100 hover:bg-gray-200 text-gray-800 rounded-xl text-xs font-semibold"
                          >
                            View Status & Pass
                          </Link>
                          <button
                            type="button"
                            onClick={() => setCreatedBooking(null)}
                            className="flex-1 py-2 bg-white text-gray-600 hover:bg-gray-50 border border-gray-200 rounded-xl text-xs font-semibold cursor-pointer"
                          >
                            New Reservation
                          </button>
                        </div>
                      </div>
                    </div>
                  </div>
                );
              }

              return (
                <>
                  <div className="flex justify-between items-start">
                    <div>
                      {hasDeal ? (
                        <div>
                          <div className="flex items-center gap-2">
                            <span className="line-through text-gray-400 text-sm font-semibold">
                              MZN {(regularNightlyRate ?? 0).toLocaleString()}
                            </span>
                            {activeBadgeLabel && (
                              <span className="px-2 py-0.5 bg-emerald-600 text-white text-[10px] font-black rounded uppercase">
                                {activeBadgeLabel}
                              </span>
                            )}
                          </div>
                          <div className="flex items-baseline gap-1 mt-0.5">
                            <span className="text-3xl font-extrabold text-emerald-700">
                              MZN {(effectiveNightlyRate ?? 0).toLocaleString()}
                            </span>
                            <span className="text-gray-500 text-sm"> / night</span>
                          </div>
                          <p className="text-[11px] font-semibold text-[#009A60] mt-1 flex items-center gap-1">
                            <Sparkles size={11} />
                            <span>{activeOfferPricing.offerName || activeOfferPricing.seasonalTag || 'Special Promotional Rate'}</span>
                          </p>
                        </div>
                      ) : (
                        <div>
                          <span className="text-3xl font-extrabold text-gray-900">
                            MZN {(regularNightlyRate ?? 0).toLocaleString()}
                          </span>
                          <span className="text-gray-500 text-sm"> / night</span>
                        </div>
                      )}
                    </div>
                    {hasGenuineRating && (
                      <div className="flex items-center gap-1 text-sm font-bold text-gray-900 bg-gray-50 px-2.5 py-1 rounded-lg border border-gray-100 shrink-0">
                        <Star size={14} className="text-amber-500 fill-amber-500" />
                        <span>{listing.rating.toFixed(1)}</span>
                      </div>
                    )}
                  </div>

                  {activeAccommodations.length > 0 && (
                    <div className="space-y-1">
                      <label htmlFor="booking-unit-select" className="block text-[10px] font-bold uppercase tracking-wider text-gray-500">
                        Selected Unit Type
                      </label>
                      <select
                        id="booking-unit-select"
                        value={selectedAccommodation?.id || ''}
                        onChange={(e) => {
                          setSelectedAccommodationId(e.target.value);
                          setBookingError(null);
                        }}
                        className="w-full px-3 py-2.5 bg-gray-50 border border-gray-300 rounded-xl text-xs font-semibold text-gray-900 focus:outline-none focus:ring-2 focus:ring-[#009A60] cursor-pointer"
                      >
                        {activeAccommodations.map((acc) => {
                          const uPromo = evaluatePromotion({ regularPrice: acc.price, offer: acc.specialOffer });
                          return (
                            <option key={acc.id} value={acc.id}>
                              {acc.name} — MZN {(uPromo.effectivePrice ?? 0).toLocaleString()} / night
                            </option>
                          );
                        })}
                      </select>
                    </div>
                  )}

                  {/* Minimum Stay Notice */}
                  <div
                    data-testid="property-minimum-stay-notice"
                    className="px-3 py-2 bg-emerald-50/80 border border-emerald-100 rounded-xl flex items-center justify-between text-xs"
                  >
                    <span className="font-medium text-emerald-900 flex items-center gap-1.5">
                      <Moon size={14} className="text-[#009A60]" />
                      Minimum Stay:
                    </span>
                    <span className="font-bold text-emerald-900">
                      {configuredMinNights !== null
                        ? `${configuredMinNights} ${configuredMinNights === 1 ? 'night' : 'nights'}`
                        : 'No host minimum stay'}
                    </span>
                  </div>

                  {isShowcaseListing ? (
                    <div
                      data-testid="showcase-reservation-unavailable"
                      className="p-4 bg-slate-50 border border-slate-200 rounded-xl space-y-2.5 text-center"
                    >
                      <div className="flex items-center justify-center gap-1.5 text-xs font-bold text-slate-900">
                        <Shield size={15} className="text-[#009A60]" />
                        <span>Showcase Property — Reservations Unavailable</span>
                      </div>
                      <p className="text-xs text-slate-600 leading-relaxed">
                        This demonstration listing is available for public discovery and preview only. Real bookings, inventory holds, and payments are disabled.
                      </p>
                      <Link
                        to="/discover"
                        className="inline-flex items-center justify-center gap-1.5 w-full py-2.5 px-4 bg-[#009A60] hover:bg-[#008250] text-white text-xs font-bold rounded-xl transition-colors"
                      >
                        <span>Explore Bookable Stays</span>
                        <ArrowRight size={14} />
                      </Link>
                    </div>
                  ) : (
                    <>
                      {/* Interactive Dates & Guests Configuration Box */}
                      <div className="border border-gray-300 rounded-xl overflow-hidden text-xs">
                        <div className="grid grid-cols-2 border-b border-gray-300">
                          <div className="p-3 border-r border-gray-300 bg-gray-50/50">
                            <label htmlFor="booking-checkin-date" className="font-bold text-gray-500 uppercase text-[10px] block mb-1">Check-in</label>
                            <input
                              id="booking-checkin-date"
                              type="date"
                              value={checkInDate}
                              min={hasActiveConfiguredWindow && effectiveAvailabilityWindow ? effectiveAvailabilityWindow.start : todayMaputo}
                              max={hasActiveConfiguredWindow && effectiveAvailabilityWindow ? effectiveAvailabilityWindow.end : undefined}
                              onChange={(e) => {
                                const nextIn = e.target.value;
                                setCheckInDate(nextIn);
                                setBookingError(null);
                                if (!nextIn) {
                                  return;
                                }
                                if (checkOutDate && checkOutDate <= nextIn) {
                                  setCheckOutDate('');
                                }
                              }}
                              className="w-full bg-transparent font-semibold text-gray-900 focus:outline-none cursor-pointer text-xs"
                            />
                          </div>
                          <div className="p-3 bg-gray-50/50">
                            <div className="flex items-center justify-between mb-1">
                              <label htmlFor="booking-checkout-date" className="font-bold text-gray-500 uppercase text-[10px] block">Checkout</label>
                              {(checkInDate || checkOutDate) && (
                                <button
                                  type="button"
                                  onClick={() => {
                                    setCheckInDate('');
                                    setCheckOutDate('');
                                    setBookingError(null);
                                  }}
                                  className="text-[10px] font-semibold text-gray-500 hover:text-gray-800 cursor-pointer"
                                >
                                  Clear
                                </button>
                              )}
                            </div>
                            <input
                              id="booking-checkout-date"
                              type="date"
                              value={checkOutDate}
                              min={minCheckoutDate}
                              max={hasActiveConfiguredWindow && effectiveAvailabilityWindow ? effectiveAvailabilityWindow.end : undefined}
                              onChange={(e) => {
                                setCheckOutDate(e.target.value);
                                setBookingError(null);
                              }}
                              className="w-full bg-transparent font-semibold text-gray-900 focus:outline-none cursor-pointer text-xs"
                            />
                          </div>
                        </div>
                        <div className="p-3 bg-gray-50/30 flex items-center justify-between">
                          <div>
                            <span className="font-bold text-gray-500 uppercase text-[10px] block">Guests</span>
                            <p className="text-sm font-semibold text-gray-900 mt-0.5">
                              {adults} {adults === 1 ? 'adult' : 'adults'}{children > 0 ? `, ${children} ${children === 1 ? 'child' : 'children'}` : ''}
                            </p>
                          </div>
                          <div className="flex items-center gap-2">
                            <div className="flex items-center gap-1 bg-white border border-gray-200 rounded-lg px-2 py-1">
                              <span className="text-[10px] text-gray-500">Adults:</span>
                              <select 
                                value={adults}
                                onChange={(e) => setAdults(Number(e.target.value))}
                                className="text-xs font-bold text-gray-900 bg-transparent focus:outline-none cursor-pointer"
                              >
                                {[1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map(n => (
                                  <option key={n} value={n}>{n}</option>
                                ))}
                              </select>
                            </div>
                            <div className="flex items-center gap-1 bg-white border border-gray-200 rounded-lg px-2 py-1">
                              <span className="text-[10px] text-gray-500">Kids:</span>
                              <select 
                                value={children}
                                onChange={(e) => setChildren(Number(e.target.value))}
                                className="text-xs font-bold text-gray-900 bg-transparent focus:outline-none cursor-pointer"
                              >
                                {[0, 1, 2, 3, 4, 5].map(n => (
                                  <option key={n} value={n}>{n}</option>
                                ))}
                              </select>
                            </div>
                          </div>
                        </div>
                      </div>

                      {(checkInDate || checkOutDate) && !stayValidation.valid && (
                        <div
                          data-testid="minimum-stay-validation-error"
                          className="p-3 bg-amber-50 border border-amber-200 rounded-xl text-xs font-medium text-amber-900"
                        >
                          {stayValidation.error}
                        </div>
                      )}

                      {bookingError && (
                        <div className="p-3 bg-rose-50 border border-rose-200 rounded-xl text-xs text-rose-700">
                          {bookingError}
                        </div>
                      )}

                      {isUnpublished ? (
                        <div className="p-4 bg-amber-50 border border-amber-300 rounded-xl text-center space-y-1">
                          <div className="flex items-center justify-center gap-1.5 text-xs font-bold text-amber-900">
                            <Clock size={15} className="text-amber-700" />
                            <span>Reservations Disabled (Unpublished Preview)</span>
                          </div>
                          <p className="text-[11px] text-amber-800">
                            Booking is disabled while host identity verification is awaiting approval.
                          </p>
                        </div>
                      ) : (
                        <button 
                          type="button"
                          onClick={handleReserveStay}
                          disabled={isSubmitting || !stayValidation.valid}
                          className="w-full bg-[#009A60] hover:bg-[#008250] disabled:bg-gray-400 text-white font-bold py-3.5 rounded-xl shadow-md hover:shadow-lg transition-all text-base cursor-pointer flex items-center justify-center gap-2"
                        >
                          {isSubmitting ? (
                            <>
                              <div className="w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin" />
                              <span>Submitting Reservation...</span>
                            </>
                          ) : (
                            <span>{user ? 'Reserve Now' : 'Sign In to Reserve'}</span>
                          )}
                        </button>
                      )}

                      {!isUnpublished && (
                        <AddToTripButton
                          groupId={linkedGroupId}
                          planItemId={searchParams.get('planItemId')}
                          item={stayValidation.valid && stayNights > 0 ? {
                            itemId: listing.id!,
                            bookingCategory: 'stay',
                            title: selectedAccommodation ? `${listing.title} — ${selectedAccommodation.name}` : listing.title,
                            city: listing.city,
                            location: listing.location,
                            image: mainPhoto?.url || listing.images?.[0],
                            dateOrStartDate: checkInDate,
                            endDate: checkOutDate,
                            totalAmount,
                            adults,
                            children,
                            accommodationId: selectedAccommodation?.id,
                          } : null}
                        />
                      )}

                      <p className="text-center text-xs text-gray-400">You won't be charged yet — Status: Unpaid</p>
                      <Link
                        to={`/messages?hostId=${listing.hostId || 'mozbook_host'}&listingId=${listing.id}&title=${encodeURIComponent(listing.title)}&hostName=${encodeURIComponent(listing.hostName || 'MozBook Host')}`}
                        className="w-full inline-flex items-center justify-center gap-1.5 py-2.5 rounded-xl border border-gray-200 hover:border-[#009A60] text-xs font-semibold text-gray-700 hover:text-[#009A60] hover:bg-[#e6f7f0] transition-colors"
                      >
                        <MessageCircle size={14} className="text-[#009A60]" />
                        <span>Have questions? Contact Host</span>
                      </Link>


                      <div className="space-y-3 text-sm text-gray-600 pt-2 border-t border-gray-100" data-testid="listing-price-breakdown">
                        {stayNights > 0 ? (
                          <>
                            <div className="flex justify-between">
                              <span>MZN {(effectiveNightlyRate ?? 0).toLocaleString()} x {stayNights} {stayNights === 1 ? 'night' : 'nights'}</span>
                              <span>MZN {((effectiveNightlyRate ?? 0) * stayNights).toLocaleString()}</span>
                            </div>
                            {hasDeal && regularNightlyRate > effectiveNightlyRate && (
                              <div className="flex justify-between text-emerald-700 font-semibold bg-emerald-50 px-2 py-1 rounded">
                                <span>Promotional savings:</span>
                                <span>-MZN {((regularNightlyRate - effectiveNightlyRate) * stayNights).toLocaleString()}</span>
                              </div>
                            )}
                            {cleaningFee > 0 && (
                              <div className="flex justify-between" data-testid="fee-line-cleaning">
                                <span>Cleaning & hospitality fee</span>
                                <span>MZN {cleaningFee.toLocaleString()}</span>
                              </div>
                            )}
                            {serviceFee > 0 && (
                              <div className="flex justify-between" data-testid="fee-line-service">
                                <span>Service fee</span>
                                <span>MZN {serviceFee.toLocaleString()}</span>
                              </div>
                            )}
                            {bedAndBreakfastFee > 0 && (
                              <div className="flex justify-between" data-testid="fee-line-bb">
                                <span>
                                  Bed & breakfast (MZN {bedAndBreakfastPerNight.toLocaleString()} x {stayPriceBreakdown.bedAndBreakfastEligibleGuests} {stayPriceBreakdown.bedAndBreakfastEligibleGuests === 1 ? 'guest' : 'guests'} x {stayNights} {stayNights === 1 ? 'night' : 'nights'})
                                </span>
                                <span>MZN {bedAndBreakfastFee.toLocaleString()}</span>
                              </div>
                            )}
                            <div className="pt-3 border-t border-gray-200 flex justify-between font-bold text-gray-900 text-base">
                              <span>Total payable</span>
                              <span>MZN {totalAmount.toLocaleString()}</span>
                            </div>
                          </>
                        ) : (
                          <div className="space-y-2 py-1">
                            <div className="text-xs text-gray-500 text-center">
                              Select valid check-in and checkout dates to calculate your stay total.
                            </div>
                            {(cleaningFee > 0 || serviceFee > 0 || bedAndBreakfastPerNight > 0) && (
                              <div className="pt-2 border-t border-gray-100 space-y-1 text-xs text-gray-600">
                                {cleaningFee > 0 && (
                                  <div className="flex justify-between">
                                    <span>Cleaning & hospitality fee</span>
                                    <span>MZN {cleaningFee.toLocaleString()}</span>
                                  </div>
                                )}
                                {serviceFee > 0 && (
                                  <div className="flex justify-between">
                                    <span>Service fee</span>
                                    <span>MZN {serviceFee.toLocaleString()}</span>
                                  </div>
                                )}
                                {bedAndBreakfastPerNight > 0 && (
                                  <div className="flex justify-between">
                                    <span>Bed & breakfast</span>
                                    <span>MZN {bedAndBreakfastPerNight.toLocaleString()} / night</span>
                                  </div>
                                )}
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                    </>
                  )}
                </>
              );
            })()}

            {/* Travel Visa & Entry Requirements Helper Card */}
            <div className="pt-2">
              <Link
                to="/info#mozambique-visa-checker"
                className="w-full p-3.5 bg-emerald-50 hover:bg-emerald-100/70 border border-emerald-200 rounded-xl flex items-center justify-between text-xs text-emerald-950 font-bold transition-all group"
              >
                <div className="flex items-center gap-2">
                  <Globe size={16} className="text-[#009A60] shrink-0" />
                  <div className="text-left">
                    <span className="block font-extrabold text-emerald-900">Mozambique Visa & Entry Checker</span>
                    <span className="text-[10px] text-emerald-700 font-normal">Check exemptions, eTA, & passport rules</span>
                  </div>
                </div>
                <span className="text-emerald-700 group-hover:translate-x-0.5 transition-transform">→</span>
              </Link>
            </div>
          </div>
        </div>
      </div>

      {!isShowcaseListing && createdBooking && (
        <CheckoutSummaryModal
          isOpen={showCheckoutModal}
          onClose={() => setShowCheckoutModal(false)}
          booking={{
            id: createdBooking.id,
            bookingRef: createdBooking.bookingRef,
            title: createdBooking.accommodationName
              ? `${createdBooking.listingTitle || listing.title} — ${createdBooking.accommodationName}`
              : (createdBooking.listingTitle || listing.title),
            category: 'stay',
            city: createdBooking.listingCity,
            location: createdBooking.listingLocation,
            image: createdBooking.listingImage,
            startDate: createdBooking.checkInDate,
            endDate: createdBooking.checkOutDate,
            nights: createdBooking.nights,
            nightlyRate: createdBooking.nightlyRate,
            cleaningFee: createdBooking.cleaningFee,
            serviceFee: createdBooking.serviceFee,
            bedAndBreakfastPerNight: createdBooking.bedAndBreakfastPerNight,
            bedAndBreakfastGuestBasis: createdBooking.bedAndBreakfastGuestBasis,
            bedAndBreakfastEligibleGuests: createdBooking.bedAndBreakfastEligibleGuests,
            bedAndBreakfastFee: createdBooking.bedAndBreakfastFee,
            totalGuests: createdBooking.totalGuests,
            adults: createdBooking.adults,
            children: createdBooking.children,
            totalAmount: createdBooking.totalAmount,
            currency: createdBooking.currency
          }}
        />
      )}
    </main>
  );
}
