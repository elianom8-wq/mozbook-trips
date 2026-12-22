import React, { useState, useEffect, useMemo, useCallback } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import {
  TrendingUp,
  MapPin,
  Award,
  Zap,
  Utensils,
  Compass,
  Map as MapIcon,
  Tag,
  Star,
  ChevronRight,
  SlidersHorizontal,
  X,
  AlertCircle,
  Building,
  Palmtree,
  Home as HomeIcon,
  Building2,
  Tent,
  LayoutGrid,
  Trees,
  Waves
} from 'lucide-react';
import { motion } from 'motion/react';
import { Listing, subscribeToListings, getEffectivePrice } from '../services/listingService';
import {
  buildImageSrcSet,
  ImageVariantsMap,
  resolveListingImageUrl,
} from '../services/imageOptimizationService';
import { ActivityTrip } from '../types/activityTrip';
import { getActivitiesTrips, getEffectiveActivityOfferPrice } from '../services/activityTripService';
import { useSearch } from '../context/SearchContext';
import ListingCard from '../components/ListingCard';
import MozambiqueInteractiveMap from '../components/MozambiqueInteractiveMap';
import { getDisplayAvailabilityText, getTodayInMaputoIso, parseIsoDateToUtcMs } from '../utils/minimumStay';
import { formatPromotionBadgeLabel } from '../utils/pricingEngine';
import { FEATURE_FLAGS } from '../config/featureFlags';

// ----------------------------------------------------------------------
// Mozambique Provinces (Official 11 first-order divisions)
// Maputo City is represented separately from Maputo Province as standard in Mozambique
// ----------------------------------------------------------------------
export interface ProvinceInfo {
  id: string;
  name: string;
  capital: string;
  region: 'South' | 'Central' | 'North';
  description: string;
  center: { lat: number; lng: number };
  highlights: string[];
}

export const MOZAMBIQUE_PROVINCES: ProvinceInfo[] = [
  {
    id: 'Maputo City',
    name: 'Maputo City',
    capital: 'Maputo',
    region: 'South',
    description: 'Vibrant capital with Baixa colonial heritage, Polana arts, seafood avenues and Catembe bay.',
    center: { lat: -25.9692, lng: 32.5732 },
    highlights: ['Costa do Sol', 'Polana Cimento', 'Feira de Artesanato', 'Maputo Waterfront']
  },
  {
    id: 'Maputo Province',
    name: 'Maputo Province',
    capital: 'Matola',
    region: 'South',
    description: 'Southern coast to Ponta do Ouro marine reserve and the Namaacha mountain waterfalls.',
    center: { lat: -25.6, lng: 32.3 },
    highlights: ['Ponta do Ouro', 'Ponta Malongane', 'Namaacha Falls', 'Maputo Special Reserve']
  },
  {
    id: 'Gaza',
    name: 'Gaza',
    capital: 'Xai-Xai',
    region: 'South',
    description: 'Warm coral reefs, Chidenguele freshwater lakes and the great Limpopo National Park.',
    center: { lat: -23.5, lng: 32.8 },
    highlights: ['Praia do Bilene', 'Praia do Xai-Xai', 'Chidenguele Lakes', 'Limpopo Safari']
  },
  {
    id: 'Inhambane',
    name: 'Inhambane',
    capital: 'Inhambane',
    region: 'South',
    description: 'The land of good people: world-class scuba diving with manta rays, whale sharks, and Bazaruto sandbars.',
    center: { lat: -23.0, lng: 34.5 },
    highlights: ['Praia do Tofo', 'Praia da Barra', 'Vilankulo', 'Bazaruto Archipelago']
  },
  {
    id: 'Sofala',
    name: 'Sofala',
    capital: 'Beira',
    region: 'Central',
    description: 'Historic port city of Beira and the world-renowned wilderness of Gorongosa National Park.',
    center: { lat: -19.0, lng: 34.8 },
    highlights: ['Gorongosa National Park', 'Beira Coastal Front', 'Chitengo Safari Camp', 'Lake Urema']
  },
  {
    id: 'Manica',
    name: 'Manica',
    capital: 'Chimoio',
    region: 'Central',
    description: 'Highland forests, Mount Binga peaks, Cabeça do Velho granite domes and rich agricultural estates.',
    center: { lat: -19.1, lng: 33.4 },
    highlights: ['Chimoio', 'Mount Binga', 'Chicamba Dam', 'Chimanimani Transfrontier Park']
  },
  {
    id: 'Tete',
    name: 'Tete',
    capital: 'Tete',
    region: 'Central',
    description: 'Mighty Zambezi River corridor, historic suspension bridge, and the vast Cahora Bassa reservoir.',
    center: { lat: -15.8, lng: 33.3 },
    highlights: ['Cahora Bassa Dam', 'Zambezi River Waterfront', 'Songo Plateau', 'Boroma Historic Church']
  },
  {
    id: 'Zambézia',
    name: 'Zambézia',
    capital: 'Quelimane',
    region: 'Central',
    description: 'Endless coconut palm groves, tea plantations of Gurué and the tranquil beaches of Zalala.',
    center: { lat: -16.8, lng: 36.8 },
    highlights: ['Praia de Zalala', 'Gurué Tea Plantations', 'Mount Namúli', 'Quelimane Port']
  },
  {
    id: 'Nampula',
    name: 'Nampula',
    capital: 'Nampula',
    region: 'North',
    description: 'UNESCO World Heritage Ilha de Moçambique, ancient dhow shipwrights and dramatic granite inselbergs.',
    center: { lat: -15.1, lng: 39.2 },
    highlights: ['Ilha de Moçambique', 'Chocas Mar', 'Nacala Bay Deep Water', 'Ribaue Inselbergs']
  },
  {
    id: 'Niassa',
    name: 'Niassa',
    capital: 'Lichinga',
    region: 'North',
    description: 'Untamed African wilderness in the Niassa Special Reserve and crystal-clear waters of Lake Niassa (Malawi).',
    center: { lat: -13.0, lng: 36.0 },
    highlights: ['Lake Niassa (Meponda & Metangula)', 'Niassa Special Reserve', 'Lichinga Highlands']
  },
  {
    id: 'Cabo Delgado',
    name: 'Cabo Delgado',
    capital: 'Pemba',
    region: 'North',
    description: 'The world’s third-largest natural bay at Pemba and the pristine coral atolls of the Quirimbas Archipelago.',
    center: { lat: -12.5, lng: 39.5 },
    highlights: ['Wimbe Beach (Pemba)', 'Quirimbas Coral Atolls', 'Ibo Island Silversmiths', 'Murrébuè Surf']
  }
];

// Published destinations are derived dynamically from genuine Firestore stays & experiences.

// Accommodation categories to browse by
const DISCOVER_CATEGORIES = [
  { id: 'all', label: 'All Stays', icon: Compass, count: 'Browse all' },
  { id: 'beachfront residence', label: 'Beachfront Stays', icon: Palmtree, count: 'Coastal views' },
  { id: 'lodge', label: 'Safari & Eco Lodges', icon: Building2, count: 'Bush & wildlife' },
  { id: 'city residence', label: 'City Residences', icon: Building, count: 'Urban centers' },
  { id: 'apartment home residence', label: 'Apartment Homes', icon: HomeIcon, count: 'Self-catering' },
  { id: 'outdoor residence', label: 'Outdoor Glamping', icon: Tent, count: 'Nature camps' },
  { id: 'country residence', label: 'Country Escapes', icon: Trees, count: 'Mountains & estates' },
  { id: 'studio apartment', label: 'Studio Suites', icon: LayoutGrid, count: 'Compact comfort' },
];

// Google Place eatery interface
interface EateryItem {
  id: string;
  name: string;
  address: string;
  city?: string;
  rating: number;
  userRatingCount: number;
  primaryType?: string;
  photoUrl?: string;
}

export default function Discover() {
  const navigate = useNavigate();
  const [searchParams, setSearchSearchParams] = useSearchParams();
  const { filters, updateFilters } = useSearch();

  // State
  const [listings, setListings] = useState<Listing[]>([]);
  const [activities, setActivities] = useState<ActivityTrip[]>([]);
  const [eateries, setEateries] = useState<EateryItem[]>([]);
  const [loadingListings, setLoadingListings] = useState(true);
  const [listingsError, setListingsError] = useState<string | null>(null);
  const [listingSubNonce, setListingSubNonce] = useState(0);
  const [loadingActivities, setLoadingActivities] = useState(true);
  const [loadingEateries, setLoadingEateries] = useState(false);
  const [eateryError, setEateryError] = useState<string | null>(null);
  const [brokenMediaIds, setBrokenMediaIds] = useState<Record<string, boolean>>({});

  // Selected province filter from query param or internal state
  const provinceParam = searchParams.get('province') || 'all';
  const selectedProvince = provinceParam;

  const setSelectedProvince = (prov: string) => {
    const next = new URLSearchParams(searchParams);
    if (prov === 'all') {
      next.delete('province');
    } else {
      next.set('province', prov);
    }
    setSearchSearchParams(next, { replace: true });
  };

  // 1. Subscribe to Listings (lightweight card projection)
  useEffect(() => {
    setLoadingListings(true);
    setListingsError(null);
    const unsub = subscribeToListings(
      (data) => {
        setListings(data || []);
        setListingsError(null);
        setLoadingListings(false);
      },
      {
        lightweight: true,
        cacheTtlMs: 60_000,
        forceRefresh: listingSubNonce > 0,
        onError: () => {
          setListingsError('Published stays are temporarily unavailable. Please retry shortly.');
          setLoadingListings(false);
        },
      }
    );
    return () => unsub();
  }, [listingSubNonce]);

  // 2. Fetch Activities & Experiences
  useEffect(() => {
    let isMounted = true;
    getActivitiesTrips({ status: 'published' })
      .then((acts) => {
        if (isMounted) {
          setActivities(acts || []);
          setLoadingActivities(false);
        }
      })
      .catch((err) => {
        console.warn('Could not load experiences for Discover:', err);
        if (isMounted) setLoadingActivities(false);
      });
    return () => {
      isMounted = false;
    };
  }, []);

  // 3. Fetch Eateries from server-side Google Places route
  const fetchEateriesForProvince = useCallback(async (provinceId: string) => {
    setLoadingEateries(true);
    setEateryError(null);

    // Resolve representative coordinates for the province
    let coords = { lat: -25.9692, lng: 32.5732 }; // default Maputo
    if (provinceId !== 'all') {
      const match = MOZAMBIQUE_PROVINCES.find(
        (p) => p.id.toLowerCase() === provinceId.toLowerCase()
      );
      if (match) {
        coords = match.center;
      }
    }

    try {
      const res = await fetch('/api/places/nearby', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          latitude: coords.lat,
          longitude: coords.lng,
          radius: provinceId === 'all' ? 25000 : 35000
        })
      });

      if (!res.ok) {
        const errorText = await res.text();
        setEateryError('Google Places data temporarily unavailable.');
        setLoadingEateries(false);
        return;
      }

      const data = await res.json();
      if (data.success && Array.isArray(data.places)) {
        const mapped: EateryItem[] = data.places.slice(0, 8).map((p: any) => {
          let photoUrl = '';
          if (p.photos && p.photos.length > 0 && p.photos[0].name) {
            photoUrl = `/api/places/photo?name=${encodeURIComponent(p.photos[0].name)}&maxHeightPx=400&maxWidthPx=600`;
          }
          return {
            id: p.id || p.google_place_id,
            name: p.name,
            address: p.shortAddress || p.address,
            city: p.shortAddress?.split(',')[0] || 'Mozambique',
            rating: typeof p.rating === 'number' ? p.rating : 0,
            userRatingCount: p.userRatingCount || 0,
            primaryType: p.primaryType || 'Restaurant',
            photoUrl
          };
        });
        setEateries(mapped);
      } else {
        setEateries([]);
      }
    } catch (err: any) {
      setEateryError('Could not connect to Google Places API.');
    } finally {
      setLoadingEateries(false);
    }
  }, []);

  useEffect(() => {
    if (!FEATURE_FLAGS.SHOW_EATERIES_FEATURE) return;
    fetchEateriesForProvince(selectedProvince);
  }, [selectedProvince, fetchEateriesForProvince]);

  // Province matcher helper
  const matchesProvince = useCallback((itemProvince?: string, itemLocation?: string, itemCity?: string): boolean => {
    if (selectedProvince === 'all') return true;

    const target = selectedProvince.toLowerCase();
    const prov = (itemProvince || '').toLowerCase();
    const loc = (itemLocation || '').toLowerCase();
    const city = (itemCity || '').toLowerCase();

    // Maputo City vs Maputo Province differentiation
    if (target === 'maputo city') {
      if (prov === 'maputo city' || prov === 'maputo cidade' || loc.includes('maputo city') || loc.includes('maputo cidade')) return true;
      if (city === 'maputo' && !loc.includes('ponta') && !loc.includes('namaacha') && !loc.includes('matola')) return true;
      return false;
    }

    if (target === 'maputo province') {
      if (prov === 'maputo province' || prov === 'maputo província' || loc.includes('maputo province')) return true;
      if (city === 'ponta do ouro' || city === 'namaacha' || city === 'matola' || loc.includes('ponta do ouro') || loc.includes('namaacha')) return true;
      return false;
    }

    // Standard province matching
    return prov.includes(target) || loc.includes(target) || city.includes(target);
  }, [selectedProvince]);

  // Section 1: Featured Stays (Genuine published listings, filtered by province)
  const trendingListings = useMemo(() => {
    return listings
      .filter((l) => matchesProvince(l.province, l.location, l.city))
      .sort((a, b) => (b.rating || 0) - (a.rating || 0))
      .slice(0, 4);
  }, [listings, matchesProvince]);

  // Section 2: Active Destinations (Dynamically aggregated from published stays & experiences)
  const publishedDestinations = useMemo(() => {
    interface DestinationBucket {
      id: string;
      city: string;
      province: string;
      staysCount: number;
      experiencesCount: number;
      image: string;
      imageVariants?: ImageVariantsMap;
    }

    const buckets = new Map<string, DestinationBucket>();

    listings
      .filter((l) => matchesProvince(l.province, l.location, l.city))
      .forEach((l) => {
        const city = (l.city || l.province || l.location || '').trim();
        if (!city) return;
        const key = city.toLowerCase();
        const existing: DestinationBucket = buckets.get(key) || {
          id: key,
          city,
          province: l.province || 'Mozambique',
          staysCount: 0,
          experiencesCount: 0,
          image: ''
        };
        existing.staysCount += 1;
        const stayCardImage = resolveListingImageUrl(l, 'card');
        if (!existing.image && stayCardImage) {
          existing.image = stayCardImage;
          existing.imageVariants = l.primaryImageVariants || l.imageMetadata?.[0]?.variants;
        }
        buckets.set(key, existing);
      });

    activities
      .filter((a) => a.status === 'published')
      .filter((a) => selectedProvince === 'all' || matchesProvince(undefined, a.city, a.city))
      .forEach((a) => {
        const city = (a.city || '').trim();
        if (!city) return;
        const key = city.toLowerCase();
        const existing: DestinationBucket = buckets.get(key) || {
          id: key,
          city,
          province: selectedProvince !== 'all' ? selectedProvince : 'Mozambique',
          staysCount: 0,
          experiencesCount: 0,
          image: ''
        };
        existing.experiencesCount += 1;
        const expCardImage = resolveListingImageUrl(
          { url: a.coverImage, imageMetadata: a.imageMetadata, images: a.images },
          'card'
        );
        if (!existing.image && expCardImage) {
          existing.image = expCardImage;
          existing.imageVariants = a.imageMetadata?.[0]?.variants;
        }
        buckets.set(key, existing);
      });

    return Array.from(buckets.values())
      .sort((a, b) => (b.staysCount + b.experiencesCount) - (a.staysCount + a.experiencesCount))
      .slice(0, 6);
  }, [listings, activities, selectedProvince, matchesProvince]);

  // Section 4: Featured Experiences (Admin-curated / verified activities)
  const featuredExperiences = useMemo(() => {
    return activities
      .filter((a) => a.status === 'published')
      .filter((a) => {
        if (selectedProvince === 'all') return true;
        return matchesProvince(undefined, a.city, a.city);
      })
      .slice(0, 3);
  }, [activities, selectedProvince, matchesProvince]);

  // Section 5: Last-Minute Deals & Current Specials (Prioritized genuine offers across stays & experiences)
  const lastMinuteDeals = useMemo(() => {
    interface DealItem {
      id: string;
      itemType: 'stay' | 'experience';
      title: string;
      image: string;
      imageVariants?: ImageVariantsMap;
      locationText: string;
      rating?: number;
      offerName?: string;
      badgeText: string;
      isUrgent: boolean; // expiring within 14 days or explicitly last-minute
      daysRemaining?: number;
      currentPrice: number;
      originalPrice: number;
      priceSubtext: string;
      bookUrl: string;
      bookLabel: string;
    }

    const todayIso = getTodayInMaputoIso();
    const todayMs = parseIsoDateToUtcMs(todayIso) ?? Date.now();

    // 1. Gather valid active offers from Stays (Listings)
    const stayDeals: DealItem[] = listings
      .filter((l) => matchesProvince(l.province, l.location, l.city))
      .map((l) => ({ listing: l, pricing: getEffectivePrice(l) }))
      .filter(({ pricing }) => pricing.hasActiveOffer && Boolean(pricing))
      .map(({ listing: l, pricing }) => {
        const offer = l.specialOffer!;
        let daysRemaining: number | undefined;
        let isUrgent = false;

        const endMs = parseIsoDateToUtcMs(offer.endDate);
        if (endMs !== null) {
          const diffDays = Math.round((endMs - todayMs) / (1000 * 60 * 60 * 24));
          if (diffDays >= 0) {
            daysRemaining = diffDays;
            if (diffDays <= 14) isUrgent = true;
          }
        }

        const discountBadge = formatPromotionBadgeLabel(pricing.evaluation) || 'SPECIAL RATE';

        return {
          id: `stay-${l.id}`,
          itemType: 'stay',
          title: l.title,
          image: resolveListingImageUrl(l, 'card'),
          imageVariants: l.primaryImageVariants || l.imageMetadata?.[0]?.variants,
          locationText: l.city || l.province || 'Mozambique',
          rating: l.rating,
          offerName: pricing.offerName || (pricing.seasonalTag ? `${pricing.seasonalTag} Special` : undefined),
          badgeText: isUrgent && daysRemaining !== undefined && daysRemaining <= 7 
            ? `${daysRemaining === 0 ? 'Ends Today' : `${daysRemaining}d left`} • ${discountBadge}` 
            : discountBadge,
          isUrgent,
          daysRemaining,
          currentPrice: pricing.currentPrice,
          originalPrice: pricing.originalPrice,
          priceSubtext: 'per night',
          bookUrl: `/listing/${l.id}`,
          bookLabel: 'Book Stay'
        };
      });

    // 2. Gather valid active offers from Experiences (Activities & Trips)
    const experienceDeals: DealItem[] = activities
      .filter((a) => a.status === 'published')
      .filter((a) => {
        if (selectedProvince === 'all') return true;
        return matchesProvince(undefined, a.city, a.city);
      })
      .map((a) => ({ activity: a, pricing: getEffectiveActivityOfferPrice(a) }))
      .filter(({ pricing }) => pricing.hasActiveOffer)
      .map(({ activity: a, pricing }) => {
        const offer = a.specialOffer!;
        let daysRemaining: number | undefined;
        let isUrgent = false;

        const endMs = parseIsoDateToUtcMs(offer.endDate);
        if (endMs !== null) {
          const diffDays = Math.round((endMs - todayMs) / (1000 * 60 * 60 * 24));
          if (diffDays >= 0) {
            daysRemaining = diffDays;
            if (diffDays <= 14) isUrgent = true;
          }
        }

        const discountBadge = formatPromotionBadgeLabel(pricing.evaluation) || 'SPECIAL RATE';

        return {
          id: `exp-${a.id}`,
          itemType: 'experience',
          title: a.title,
          image: resolveListingImageUrl(
            { url: a.coverImage, imageMetadata: a.imageMetadata, images: a.images },
            'card'
          ),
          imageVariants: a.imageMetadata?.[0]?.variants,
          locationText: a.city || 'Mozambique',
          rating: a.rating,
          offerName: pricing.offerName || (pricing.seasonalTag ? `${pricing.seasonalTag} Special` : undefined),
          badgeText: isUrgent && daysRemaining !== undefined && daysRemaining <= 7 
            ? `${daysRemaining === 0 ? 'Ends Today' : `${daysRemaining}d left`} • ${discountBadge}` 
            : discountBadge,
          isUrgent,
          daysRemaining,
          currentPrice: pricing.currentPrice,
          originalPrice: pricing.originalPrice,
          priceSubtext: a.pricingType === 'per_group' ? 'per group' : a.pricingType === 'per_booking' ? 'per booking' : 'per person',
          bookUrl: `/trips?select=${a.id}`,
          bookLabel: 'Book Experience'
        };
      });

    // Priority 1: Verified near-term deadline / qualifying last-minute booking window
    // Priority 2: Other current specials (valid active offers even when not expiring soon)
    const combined = [...stayDeals, ...experienceDeals];

    // Sort: urgent deals first (by least days remaining), then by highest savings percentage
    combined.sort((a, b) => {
      if (a.isUrgent && !b.isUrgent) return -1;
      if (!a.isUrgent && b.isUrgent) return 1;
      if (a.isUrgent && b.isUrgent && a.daysRemaining !== undefined && b.daysRemaining !== undefined) {
        return a.daysRemaining - b.daysRemaining;
      }
      const savingPercentA = a.originalPrice > 0 ? (a.originalPrice - a.currentPrice) / a.originalPrice : 0;
      const savingPercentB = b.originalPrice > 0 ? (b.originalPrice - b.currentPrice) / b.originalPrice : 0;
      return savingPercentB - savingPercentA;
    });

    return combined.slice(0, 4);
  }, [listings, activities, selectedProvince, matchesProvince]);

  // Section 7: Categories distribution
  const selectedCategoryListings = useCallback((categoryId: string) => {
    if (categoryId === 'all') {
      return listings.filter((l) => matchesProvince(l.province, l.location, l.city)).length;
    }
    return listings
      .filter((l) => matchesProvince(l.province, l.location, l.city))
      .filter((l) => l.residenceType === categoryId || l.category === categoryId)
      .length;
  }, [listings, matchesProvince]);

  // Helper to navigate preserving Search / Travel Companion context while clearing stale dates
  const handleDestinationSelect = (destinationName: string) => {
    updateFilters({ destination: destinationName, checkIn: '', checkOut: '', datePreset: '' });
    navigate(`/?destination=${encodeURIComponent(destinationName)}`);
  };

  const handleCategorySelect = (categoryId: string) => {
    if (categoryId === 'all') {
      navigate('/');
    } else {
      navigate(`/?category=${encodeURIComponent(categoryId)}`);
    }
  };

  const currentProvinceInfo = useMemo(() => {
    if (selectedProvince === 'all') return null;
    return MOZAMBIQUE_PROVINCES.find(
      (p) => p.id.toLowerCase() === selectedProvince.toLowerCase()
    );
  }, [selectedProvince]);

  // Province-level listing counts for map and statistics
  const listingCounts = useMemo(() => {
    const counts: Record<string, number> = {};
    MOZAMBIQUE_PROVINCES.forEach((p) => {
      counts[p.id] = listings.filter((l) => {
        const prov = (l.province || '').toLowerCase();
        const loc = (l.location || '').toLowerCase();
        const city = (l.city || '').toLowerCase();
        const target = p.id.toLowerCase();
        if (target === 'maputo city') {
          if (prov === 'maputo city' || prov === 'maputo cidade' || loc.includes('maputo city') || loc.includes('maputo cidade')) return true;
          if (city === 'maputo' && !loc.includes('ponta') && !loc.includes('namaacha') && !loc.includes('matola')) return true;
          return false;
        }
        if (target === 'maputo province') {
          if (prov === 'maputo province' || prov === 'maputo província' || loc.includes('maputo province')) return true;
          if (city === 'ponta do ouro' || city === 'namaacha' || city === 'matola' || loc.includes('ponta do ouro') || loc.includes('namaacha')) return true;
          return false;
        }
        return prov.includes(target) || loc.includes(target) || city.includes(target);
      }).length;
    });
    return counts;
  }, [listings]);

  return (
    <main className="min-h-screen bg-gray-50/60 pb-36">
      {/* Hero / Header Banner */}
      <section className="bg-gradient-to-b from-white via-white to-gray-50/80 border-b border-gray-200 pt-8 pb-10 px-4 md:px-8">
        <div className="max-w-7xl mx-auto">
          <div className="flex flex-col md:flex-row md:items-end justify-between gap-6">
            <div>
              <div className="inline-flex items-center gap-2 px-3 py-1 bg-emerald-50 text-[#009A60] rounded-full text-xs font-bold mb-3 border border-emerald-200">
                <Compass size={14} className="animate-spin" style={{ animationDuration: '8s' }} />
                <span>MozBook Discover · Official Exploration Guide</span>
              </div>
              <h1 className="text-3xl sm:text-4xl lg:text-5xl font-black text-gray-900 tracking-tight">
                Discover Mozambique
              </h1>
              <p className="text-base sm:text-lg text-gray-600 mt-2 max-w-2xl">
                Explore real verified stays, untouched Indian Ocean coral archipelagos, authentic culinary spots, and curated safaris across 11 provinces.
              </p>
            </div>

            {/* Quick Stats or Actions */}
            <div className="flex items-center gap-3 shrink-0">
              {FEATURE_FLAGS.SHOW_EATERIES_FEATURE && (
                <Link
                  to="/eateries"
                  className="px-4 py-2.5 bg-white border border-gray-200 hover:border-gray-300 text-gray-700 rounded-xl text-xs font-bold transition-all shadow-xs flex items-center gap-2"
                >
                  <Utensils size={15} className="text-[#009A60]" />
                  <span>Eateries & Check-in</span>
                </Link>
              )}
              <Link
                to="/trips"
                className="px-4 py-2.5 bg-[#009A60] hover:bg-[#008250] text-white rounded-xl text-xs font-bold transition-all shadow-xs flex items-center gap-2"
              >
                <Waves size={15} />
                <span>MozBook Trips</span>
              </Link>
            </div>
          </div>

          {/* Interactive Province Selector Pills */}
          <div className="mt-8 pt-6 border-t border-gray-100">
            <div className="flex items-center justify-between mb-3">
              <div className="flex items-center gap-2">
                <MapPin size={16} className="text-[#009A60]" />
                <span className="text-xs font-bold uppercase tracking-wider text-gray-500">
                  Filter Discover by Province:
                </span>
              </div>
              {selectedProvince !== 'all' && (
                <button
                  type="button"
                  onClick={() => setSelectedProvince('all')}
                  className="text-xs font-semibold text-[#009A60] hover:underline flex items-center gap-1 cursor-pointer"
                >
                  <X size={13} />
                  <span>Show All Mozambique</span>
                </button>
              )}
            </div>

            <div className="flex items-center gap-2 overflow-x-auto no-scrollbar py-1">
              <button
                type="button"
                onClick={() => setSelectedProvince('all')}
                className={`px-4 py-2 rounded-xl text-xs font-bold whitespace-nowrap transition-all cursor-pointer ${
                  selectedProvince === 'all'
                    ? 'bg-gray-900 text-white shadow-xs'
                    : 'bg-white border border-gray-200 text-gray-700 hover:bg-gray-100'
                }`}
              >
                All Mozambique ({MOZAMBIQUE_PROVINCES.length})
              </button>

              {MOZAMBIQUE_PROVINCES.map((prov) => {
                const isSelected = selectedProvince.toLowerCase() === prov.id.toLowerCase();
                return (
                  <button
                    key={prov.id}
                    type="button"
                    onClick={() => setSelectedProvince(prov.id)}
                    className={`px-3.5 py-2 rounded-xl text-xs font-bold whitespace-nowrap transition-all cursor-pointer flex items-center gap-1.5 ${
                      isSelected
                        ? 'bg-[#009A60] text-white shadow-xs'
                        : 'bg-white border border-gray-200 text-gray-700 hover:bg-gray-100 hover:border-gray-300'
                    }`}
                  >
                    <span>{prov.name}</span>
                    <span className="text-[10px] opacity-75">· {prov.region}</span>
                  </button>
                );
              })}
            </div>

            {/* Active province info badge */}
            {currentProvinceInfo && (
              <motion.div
                initial={{ opacity: 0, y: -6 }}
                animate={{ opacity: 1, y: 0 }}
                className="mt-4 p-4 bg-emerald-50/80 border border-emerald-200 rounded-2xl flex flex-col sm:flex-row sm:items-center justify-between gap-3"
              >
                <div>
                  <div className="flex items-center gap-2">
                    <span className="text-xs font-black text-emerald-900 uppercase tracking-wider">
                      Currently Exploring: {currentProvinceInfo.name}
                    </span>
                    <span className="px-2 py-0.5 bg-emerald-200/70 text-emerald-900 rounded-full text-[10px] font-bold">
                      Capital: {currentProvinceInfo.capital}
                    </span>
                  </div>
                  <p className="text-xs text-emerald-800 mt-1">
                    {currentProvinceInfo.description}
                  </p>
                </div>
                <div className="flex items-center gap-1.5 flex-wrap">
                  {currentProvinceInfo.highlights.slice(0, 3).map((hl) => (
                    <span
                      key={hl}
                      className="px-2.5 py-1 bg-white text-emerald-900 border border-emerald-200 rounded-lg text-[11px] font-semibold"
                    >
                      {hl}
                    </span>
                  ))}
                </div>
              </motion.div>
            )}
          </div>
        </div>
      </section>

      {/* Main Discover Container */}
      <div className="max-w-7xl mx-auto px-4 md:px-8 py-10 space-y-16">

        {/* ================================================================= */}
        {/* 1. FEATURED STAYS */}
        {/* ================================================================= */}
        <section id="trending-now">
          <div className="flex items-center justify-between mb-6">
            <div className="flex items-center gap-2.5">
              <div className="p-2 bg-emerald-100 text-[#009A60] rounded-xl">
                <TrendingUp size={20} />
              </div>
              <div>
                <h2 className="text-2xl font-black text-gray-900 tracking-tight">
                  Published Stays
                </h2>
                <p className="text-xs text-gray-500">
                  Available accommodations in Mozambique published by MozBook partner hosts
                </p>
              </div>
            </div>

            <Link
              to="/"
              className="text-xs font-bold text-[#009A60] hover:text-[#008250] flex items-center gap-1"
            >
              <span>View all stays</span>
              <ChevronRight size={14} />
            </Link>
          </div>

          {loadingListings ? (
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-6 animate-pulse">
              {[1, 2, 3, 4].map((i) => (
                <div key={i} className="h-72 bg-gray-200 rounded-2xl"></div>
              ))}
            </div>
          ) : listingsError ? (
            <div className="p-8 bg-white border border-amber-200 rounded-2xl text-center">
              <AlertCircle size={32} className="mx-auto text-amber-600 mb-2" />
              <h4 className="font-bold text-gray-900 text-sm">Unable to load published stays</h4>
              <p className="text-xs text-gray-500 mt-1 max-w-md mx-auto">{listingsError}</p>
              <button
                type="button"
                onClick={() => setListingSubNonce((n) => n + 1)}
                className="mt-4 px-4 py-2 bg-[#009A60] hover:bg-[#008250] text-white rounded-xl text-xs font-bold cursor-pointer"
              >
                Retry
              </button>
            </div>
          ) : trendingListings.length > 0 ? (
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-6">
              {trendingListings.map((listing) => (
                <ListingCard
                  key={listing.id}
                  id={listing.id!}
                  title={listing.title}
                  location={listing.location}
                  price={listing.price}
                  rating={listing.rating}
                  image={resolveListingImageUrl(listing, 'card')}
                  imageVariants={listing.primaryImageVariants || listing.imageMetadata?.[0]?.variants}
                  imageMetadata={listing.imageMetadata}
                  dates={getDisplayAvailabilityText(listing)}
                  residenceType={listing.residenceType}
                  specialOffer={listing.specialOffer}
                />
              ))}
            </div>
          ) : (
            <div className="p-8 bg-white border border-gray-200 rounded-2xl text-center">
              <Compass size={32} className="mx-auto text-gray-400 mb-2" />
              <h4 className="font-bold text-gray-900 text-sm">
                {selectedProvince !== 'all' ? `No Published Stays in ${selectedProvince} Yet` : 'No Published Stays Yet'}
              </h4>
              <p className="text-xs text-gray-500 mt-1 max-w-md mx-auto">
                {selectedProvince !== 'all'
                  ? `No accommodation records matched “${selectedProvince}”. Try switching to All Mozambique to view all published stays.`
                  : 'Partner accommodations will appear here as soon as hosts publish their properties.'}
              </p>
              {selectedProvince !== 'all' && (
                <button
                  type="button"
                  onClick={() => setSelectedProvince('all')}
                  className="mt-4 px-4 py-2 bg-gray-900 text-white rounded-xl text-xs font-bold cursor-pointer"
                >
                  Reset to All Mozambique
                </button>
              )}
            </div>
          )}
        </section>


        {/* ================================================================= */}
        {/* 2. ACTIVE DESTINATIONS (FROM PUBLISHED PARTNER INVENTORY) */}
        {/* ================================================================= */}
        <section id="top-destinations">
          <div className="flex items-center justify-between mb-6">
            <div className="flex items-center gap-2.5">
              <div className="p-2 bg-blue-100 text-blue-600 rounded-xl">
                <MapPin size={20} />
              </div>
              <div>
                <h2 className="text-2xl font-black text-gray-900 tracking-tight">
                  Destinations With Active Inventory
                </h2>
                <p className="text-xs text-gray-500">
                  Cities & regions across Mozambique with currently published stays or experiences
                </p>
              </div>
            </div>
          </div>

          {loadingListings && loadingActivities ? (
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6 animate-pulse">
              {[1, 2, 3].map((i) => (
                <div key={i} className="h-64 bg-gray-200 rounded-2xl"></div>
              ))}
            </div>
          ) : publishedDestinations.length > 0 ? (
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
              {publishedDestinations.map((dest) => {
                const countParts: string[] = [];
                if (dest.staysCount > 0) countParts.push(`${dest.staysCount} stay${dest.staysCount === 1 ? '' : 's'}`);
                if (dest.experiencesCount > 0) countParts.push(`${dest.experiencesCount} experience${dest.experiencesCount === 1 ? '' : 's'}`);
                const hasImage = Boolean(dest.image && !brokenMediaIds[`dest-${dest.id}`]);

                return (
                  <div
                    key={dest.id}
                    onClick={() => handleDestinationSelect(dest.city)}
                    className="group bg-white border border-gray-200 rounded-2xl overflow-hidden hover:shadow-xl transition-all cursor-pointer flex flex-col justify-between"
                  >
                    <div className="relative aspect-[16/10] overflow-hidden bg-gray-100">
                      {hasImage ? (
                        <img
                          src={dest.image}
                          srcSet={buildImageSrcSet(dest.imageVariants)}
                          sizes={dest.imageVariants ? '(max-width: 768px) 100vw, (max-width: 1024px) 50vw, 33vw' : undefined}
                          alt={dest.city}
                          loading="lazy"
                          decoding="async"
                          className="w-full h-full object-cover group-hover:scale-105 transition-transform duration-500"
                          onError={() => setBrokenMediaIds(prev => ({ ...prev, [`dest-${dest.id}`]: true }))}
                        />
                      ) : (
                        <div className="w-full h-full flex flex-col items-center justify-center bg-gradient-to-br from-emerald-50 to-teal-100 text-[#009A60]">
                          <MapPin size={32} className="opacity-60" />
                        </div>
                      )}
                      <div className="absolute inset-0 bg-gradient-to-t from-black/70 via-black/20 to-transparent"></div>
                      <span className="absolute top-3 left-3 px-2.5 py-1 bg-white/90 backdrop-blur-xs text-gray-900 rounded-full text-[10px] font-bold">
                        {dest.province}
                      </span>
                      <span className="absolute top-3 right-3 px-2.5 py-1 bg-[#009A60] text-white rounded-full text-[10px] font-extrabold">
                        {countParts.join(' · ')}
                      </span>
                      <div className="absolute bottom-3 left-3 right-3 text-white">
                        <h3 className="text-lg font-black leading-tight drop-shadow-sm">
                          {dest.city}
                        </h3>
                      </div>
                    </div>

                    <div className="p-5 flex-1 flex flex-col justify-between">
                      <p className="text-xs text-gray-600 leading-relaxed">
                        {countParts.join(' and ')} currently published in {dest.city}.
                      </p>
                      <div className="mt-4 pt-3 border-t border-gray-100 flex items-center justify-between">
                        <span className="text-[11px] font-semibold text-[#009A60]">
                          Browse stays in {dest.city}
                        </span>
                        <ChevronRight size={14} className="text-[#009A60] group-hover:translate-x-1 transition-transform" />
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="p-8 bg-white border border-gray-200 rounded-2xl text-center">
              <MapPin size={32} className="mx-auto text-gray-400 mb-2" />
              <h4 className="font-bold text-gray-900 text-sm">
                No Published Destinations {selectedProvince !== 'all' ? `in ${selectedProvince} ` : ''}Yet
              </h4>
              <p className="text-xs text-gray-500 mt-1 max-w-md mx-auto">
                Destinations appear here automatically as verified partners publish stays and experiences across Mozambique. Use the interactive provincial map below to explore provinces.
              </p>
            </div>
          )}
        </section>


        {/* ================================================================= */}
        {/* 4. FEATURED EXPERIENCES */}
        {/* ================================================================= */}
        <section id="featured-experiences">
          <div className="flex items-center justify-between mb-6">
            <div className="flex items-center gap-2.5">
              <div className="p-2 bg-purple-100 text-purple-700 rounded-xl">
                <Award size={20} />
              </div>
              <div>
                <h2 className="text-2xl font-black text-gray-900 tracking-tight">
                  Published Experiences
                </h2>
                <p className="text-xs text-gray-500">
                  Ocean excursions, safaris & guided Mozambique expeditions from verified operators
                </p>
              </div>
            </div>

            <Link
              to="/trips"
              className="text-xs font-bold text-[#009A60] hover:text-[#008250] flex items-center gap-1"
            >
              <span>Explore all trips</span>
              <ChevronRight size={14} />
            </Link>
          </div>

          {loadingActivities ? (
            <div className="grid grid-cols-1 md:grid-cols-3 gap-6 animate-pulse">
              {[1, 2, 3].map((i) => (
                <div key={i} className="h-64 bg-gray-200 rounded-2xl"></div>
              ))}
            </div>
          ) : featuredExperiences.length > 0 ? (
            <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
              {featuredExperiences.map((act) => {
                const expImg = resolveListingImageUrl(
                  { url: act.coverImage, imageMetadata: act.imageMetadata, images: act.images },
                  'card'
                );
                const expSrcSet = buildImageSrcSet(act.imageMetadata?.[0]?.variants);
                const hasExpImage = Boolean(expImg && !brokenMediaIds[`exp-${act.id}`]);
                return (
                <div
                  key={act.id}
                  className="bg-white border border-gray-200 rounded-2xl overflow-hidden hover:shadow-lg transition-all flex flex-col justify-between group"
                >
                  <div className="relative aspect-[16/10] bg-gray-100 overflow-hidden">
                    {hasExpImage ? (
                      <img
                        src={expImg}
                        srcSet={expSrcSet}
                        sizes={expSrcSet ? '(max-width: 768px) 100vw, 33vw' : undefined}
                        alt={act.title}
                        loading="lazy"
                        decoding="async"
                        className="w-full h-full object-cover group-hover:scale-105 transition-transform duration-300"
                        onError={() => setBrokenMediaIds(prev => ({ ...prev, [`exp-${act.id}`]: true }))}
                      />
                    ) : (
                      <div className="w-full h-full flex flex-col items-center justify-center bg-gradient-to-br from-emerald-50 to-teal-100 text-[#009A60]">
                        <Compass size={32} className="opacity-50 mb-1" />
                        <span className="text-[11px] font-medium text-gray-500">No photo uploaded</span>
                      </div>
                    )}
                    <span className="absolute top-3 left-3 px-2.5 py-1 bg-white/90 backdrop-blur-xs text-gray-900 rounded-full text-[10px] font-bold">
                      {act.category}
                    </span>
                    <span className="absolute top-3 right-3 px-2.5 py-1 bg-[#009A60] text-white rounded-full text-[10px] font-extrabold">
                      {act.city}
                    </span>
                  </div>

                  <div className="p-5 flex-1 flex flex-col justify-between">
                    <div>
                      <h3 className="font-bold text-base text-gray-900 leading-snug">
                        {act.title}
                      </h3>
                      <p className="text-xs text-gray-600 mt-2 line-clamp-2">
                        {act.shortDescription || act.description}
                      </p>
                    </div>

                    <div className="mt-4 pt-3 border-t border-gray-100 flex items-center justify-between">
                      <div>
                        <span className="text-[10px] text-gray-400 block font-semibold">From</span>
                        {(() => {
                          const actPricing = getEffectiveActivityOfferPrice(act);
                          const actPrice = actPricing.currentPrice || act.priceAdult || 0;
                          return (
                            <div className="flex items-baseline gap-1.5">
                              <span className="text-sm font-black text-gray-900">
                                {(actPrice ?? 0).toLocaleString()} MZN
                              </span>
                              {actPricing.hasActiveOffer && (
                                <span className="text-[11px] text-gray-400 line-through">
                                  {(actPricing.originalPrice ?? 0).toLocaleString()} MZN
                                </span>
                              )}
                            </div>
                          );
                        })()}
                      </div>
                      <Link
                        to={`/trips?select=${act.id}`}
                        className="px-4 py-2 bg-[#009A60] hover:bg-[#008250] text-white rounded-xl text-xs font-bold transition-all shadow-xs"
                      >
                        Book Experience
                      </Link>
                    </div>
                  </div>
                </div>
                );
              })}
            </div>
          ) : (
            <div className="p-8 bg-white border border-gray-200 rounded-2xl text-center">
              <Award size={32} className="mx-auto text-gray-400 mb-2" />
              <p className="text-xs text-gray-500">
                No active experiences currently registered in {selectedProvince}. View all available trips on the Trips page.
              </p>
              <Link
                to="/trips"
                className="mt-4 inline-block px-4 py-2 bg-[#009A60] text-white rounded-xl text-xs font-bold"
              >
                Browse All MozBook Trips
              </Link>
            </div>
          )}
        </section>


        {/* ================================================================= */}
        {/* 5. LAST-MINUTE DEALS */}
        {/* ================================================================= */}
        <section id="last-minute-deals">
          <div className="flex items-center justify-between mb-6">
            <div className="flex items-center gap-2.5">
              <div className="p-2 bg-emerald-100 text-[#009A60] rounded-xl">
                <Zap size={20} />
              </div>
              <div>
                <h2 className="text-2xl font-black text-gray-900 tracking-tight">
                  Last-Minute Deals
                </h2>
                <p className="text-xs text-gray-500">
                  Active, verified special offers with confirmed availability & transparent pricing
                </p>
              </div>
            </div>
          </div>

          {lastMinuteDeals.length > 0 ? (
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-6">
              {lastMinuteDeals.map((deal) => {
                const hasDealImage = Boolean(deal.image && !brokenMediaIds[deal.id]);
                return (
                  <div
                    key={deal.id}
                    className="bg-white border border-gray-200 rounded-2xl overflow-hidden hover:shadow-lg transition-all group flex flex-col justify-between"
                  >
                    <div className="relative aspect-square bg-gray-100 overflow-hidden">
                      {hasDealImage ? (
                        <img
                          src={deal.image}
                          srcSet={buildImageSrcSet(deal.imageVariants)}
                          sizes={deal.imageVariants ? '(max-width: 640px) 100vw, (max-width: 1024px) 50vw, 25vw' : undefined}
                          alt={deal.title}
                          loading="lazy"
                          decoding="async"
                          className="w-full h-full object-cover group-hover:scale-105 transition-transform duration-300"
                          onError={() => setBrokenMediaIds(prev => ({ ...prev, [deal.id]: true }))}
                        />
                      ) : (
                        <div className="w-full h-full flex flex-col items-center justify-center bg-gradient-to-br from-emerald-50 to-teal-100 text-[#009A60]">
                          <Tag size={32} className="opacity-50 mb-1" />
                          <span className="text-[11px] font-medium text-gray-500">No photo uploaded</span>
                        </div>
                      )}
                      <div className="absolute top-3 left-3 px-2.5 py-1 bg-emerald-600 text-white rounded-full text-[10px] font-extrabold flex items-center gap-1 shadow-md">
                        <Tag size={12} />
                        <span>{deal.badgeText}</span>
                      </div>
                      <div className="absolute top-3 right-3 px-2 py-0.5 bg-black/60 backdrop-blur-xs text-white rounded-full text-[9px] font-bold uppercase tracking-wider">
                        {deal.itemType === 'stay' ? 'Stay' : 'Experience'}
                      </div>
                    </div>

                    <div className="p-4 flex-1 flex flex-col justify-between">
                      <div>
                        <div className="flex items-center justify-between text-xs text-gray-500 mb-1">
                          <span className="font-semibold">{deal.locationText}</span>
                          {typeof deal.rating === 'number' && deal.rating > 0 && (
                            <span className="flex items-center gap-1 font-bold text-gray-900">
                              <Star size={13} className="text-amber-500 fill-amber-500" />
                              {deal.rating.toFixed(1)}
                            </span>
                          )}
                        </div>
                        <h4 className="font-bold text-sm text-gray-900 line-clamp-1">
                          {deal.title}
                        </h4>
                        {deal.offerName && (
                          <p className="text-[11px] text-emerald-700 font-semibold mt-1 line-clamp-1">
                            {deal.offerName}
                          </p>
                        )}
                      </div>

                      <div className="mt-4 pt-3 border-t border-gray-100 flex items-center justify-between">
                        <div>
                          <div className="flex items-baseline gap-1.5">
                            <span className="text-base font-black text-gray-900">
                              {(deal.currentPrice ?? 0).toLocaleString()} MZN
                            </span>
                            {deal.originalPrice > deal.currentPrice && (
                              <span className="text-xs text-gray-400 line-through">
                                {(deal.originalPrice ?? 0).toLocaleString()} MZN
                              </span>
                            )}
                          </div>
                          <span className="text-[10px] text-gray-400 block font-medium">
                            {deal.priceSubtext}
                          </span>
                        </div>
                        <Link
                          to={deal.bookUrl}
                          className="px-3.5 py-1.5 bg-[#009A60] hover:bg-[#008250] text-white rounded-xl text-xs font-bold transition-all"
                        >
                          {deal.bookLabel}
                        </Link>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="p-8 bg-white border border-gray-200 rounded-2xl text-center">
              <Zap size={32} className="mx-auto text-gray-400 mb-2" />
              <h4 className="font-bold text-gray-900 text-sm">
                No Active Special Offers {selectedProvince !== 'all' ? `in ${selectedProvince}` : 'Right Now'}
              </h4>
              <p className="text-xs text-gray-500 mt-1 max-w-md mx-auto">
                Host properties and experience guides publish seasonal promotions regularly. Browse available verified stays, activities and trips across Mozambique.
              </p>
              <div className="mt-4 flex flex-wrap items-center justify-center gap-3">
                <Link
                  to="/"
                  className="px-4 py-2 bg-[#009A60] hover:bg-[#008250] text-white rounded-xl text-xs font-bold transition-all shadow-xs"
                >
                  Browse Available Stays
                </Link>
                <Link
                  to="/trips"
                  className="px-4 py-2 bg-gray-100 hover:bg-gray-200 text-gray-800 rounded-xl text-xs font-bold transition-all"
                >
                  Browse Activities & Trips
                </Link>
                {selectedProvince !== 'all' && (
                  <button
                    type="button"
                    onClick={() => setSelectedProvince('all')}
                    className="px-4 py-2 border border-gray-200 hover:border-gray-300 text-gray-700 rounded-xl text-xs font-bold transition-all cursor-pointer"
                  >
                    View All Mozambique Deals
                  </button>
                )}
              </div>
            </div>
          )}
        </section>


        {/* ================================================================= */}
        {/* 6. RESTAURANTS & EATERIES (Google Places live integration) */}
        {/* ================================================================= */}
        {FEATURE_FLAGS.SHOW_EATERIES_FEATURE && (
        <section id="restaurants-eateries">
          <div className="flex items-center justify-between mb-6">
            <div className="flex items-center gap-2.5">
              <div className="p-2 bg-orange-100 text-orange-700 rounded-xl">
                <Utensils size={20} />
              </div>
              <div>
                <h2 className="text-2xl font-black text-gray-900 tracking-tight">
                  Restaurants & Eateries
                </h2>
                <p className="text-xs text-gray-500">
                  Authentic Mozambican seafood, cafes & eateries powered by Google Places
                </p>
              </div>
            </div>

            <Link
              to="/eateries"
              className="text-xs font-bold text-[#009A60] hover:text-[#008250] flex items-center gap-1"
            >
              <span>Social check-in & reviews</span>
              <ChevronRight size={14} />
            </Link>
          </div>

          {loadingEateries ? (
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-6 animate-pulse">
              {[1, 2, 3, 4].map((i) => (
                <div key={i} className="h-60 bg-gray-200 rounded-2xl"></div>
              ))}
            </div>
          ) : eateryError ? (
            <div className="p-6 bg-amber-50 border border-amber-200 rounded-2xl flex items-center gap-3 text-xs text-amber-900">
              <AlertCircle size={18} className="text-amber-600 shrink-0" />
              <span>{eateryError} You can browse social check-ins and member tips on the dedicated Eateries tab.</span>
            </div>
          ) : eateries.length > 0 ? (
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-6">
              {eateries.map((eatery) => (
                <div
                  key={eatery.id}
                  className="bg-white border border-gray-200 rounded-2xl overflow-hidden hover:shadow-lg transition-all flex flex-col justify-between"
                >
                  <div className="relative aspect-[16/10] bg-gray-100 overflow-hidden">
                    {eatery.photoUrl ? (
                      <img
                        src={eatery.photoUrl}
                        alt={eatery.name}
                        className="w-full h-full object-cover"
                        onError={(e) => {
                          // Fallback to placeholder if photo fails to load
                          (e.target as HTMLElement).style.display = 'none';
                        }}
                      />
                    ) : (
                      <div className="w-full h-full flex items-center justify-center bg-gray-100 text-gray-400">
                        <Utensils size={30} />
                      </div>
                    )}
                    <span className="absolute top-2.5 left-2.5 px-2.5 py-0.5 bg-white/90 backdrop-blur-xs text-gray-800 rounded-full text-[10px] font-bold">
                      {eatery.primaryType || 'Restaurant'}
                    </span>
                  </div>

                  <div className="p-4 flex-1 flex flex-col justify-between">
                    <div>
                      <h4 className="font-bold text-sm text-gray-900 line-clamp-1">
                        {eatery.name}
                      </h4>
                      <p className="text-xs text-gray-500 mt-1 line-clamp-2">
                        {eatery.address}
                      </p>
                    </div>

                    <div className="mt-3 pt-3 border-t border-gray-100 flex items-center justify-between">
                      <div className="flex items-center gap-1 text-xs font-bold text-gray-900">
                        {eatery.rating > 0 && (
                          <>
                            <Star size={13} className="text-amber-500 fill-amber-500" />
                            <span>{eatery.rating}</span>
                          </>
                        )}
                        {eatery.userRatingCount > 0 && (
                          <span className="text-gray-400 font-normal text-[10px]">
                            ({eatery.userRatingCount})
                          </span>
                        )}
                      </div>

                      <Link
                        to="/eateries"
                        className="text-[11px] font-bold text-[#009A60] hover:underline"
                      >
                        Check In →
                      </Link>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <div className="p-8 bg-white border border-gray-200 rounded-2xl text-center">
              <Utensils size={32} className="mx-auto text-gray-400 mb-2" />
              <p className="text-xs text-gray-500">
                No Google Places records retrieved for {selectedProvince} within this search radius.
              </p>
            </div>
          )}
        </section>
        )}


        {/* ================================================================= */}
        {/* 7. EXPLORE BY CATEGORY */}
        {/* ================================================================= */}
        <section id="explore-by-category">
          <div className="flex items-center justify-between mb-6">
            <div className="flex items-center gap-2.5">
              <div className="p-2 bg-emerald-100 text-[#009A60] rounded-xl">
                <SlidersHorizontal size={20} />
              </div>
              <div>
                <h2 className="text-2xl font-black text-gray-900 tracking-tight">
                  Explore by Category
                </h2>
                <p className="text-xs text-gray-500">
                  Filter MozBook by canonical property types and living styles
                </p>
              </div>
            </div>
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-8 gap-3">
            {DISCOVER_CATEGORIES.map((cat) => {
              const Icon = cat.icon;
              const count = selectedCategoryListings(cat.id);
              return (
                <button
                  key={cat.id}
                  type="button"
                  onClick={() => handleCategorySelect(cat.id)}
                  className="p-4 bg-white border border-gray-200 hover:border-[#009A60] rounded-2xl text-center transition-all group hover:shadow-md cursor-pointer flex flex-col items-center justify-between gap-3"
                >
                  <div className="p-3 bg-gray-50 group-hover:bg-emerald-50 text-gray-700 group-hover:text-[#009A60] rounded-xl transition-colors">
                    <Icon size={22} />
                  </div>
                  <div>
                    <span className="block text-xs font-bold text-gray-900 leading-tight">
                      {cat.label}
                    </span>
                    <span className="text-[10px] text-gray-400 font-semibold mt-1 block">
                      {count} stay{count === 1 ? '' : 's'}
                    </span>
                  </div>
                </button>
              );
            })}
          </div>
        </section>


        {/* ================================================================= */}
        {/* 8. EXPLORE MOZAMBIQUE — Interactive Provincial Map */}
        {/* ================================================================= */}
        <section id="explore-map">
          <div className="flex items-center justify-between mb-6">
            <div className="flex items-center gap-2.5">
              <div className="p-2 bg-emerald-100 text-[#009A60] rounded-xl">
                <MapIcon size={20} />
              </div>
              <div>
                <h2 className="text-2xl font-black text-gray-900 tracking-tight">
                  Explore Mozambique
                </h2>
                <p className="text-xs text-gray-500">
                  Geographic territorial map of Mozambique with 11 first-order divisions and Maputo City represented separately
                </p>
              </div>
            </div>
            {selectedProvince !== 'all' && (
              <button
                type="button"
                onClick={() => setSelectedProvince('all')}
                className="text-xs font-bold text-[#009A60] hover:underline cursor-pointer"
              >
                Reset Map Filter
              </button>
            )}
          </div>

          <MozambiqueInteractiveMap
            selectedProvince={selectedProvince === 'all' ? 'Maputo City' : selectedProvince}
            onSelectProvince={(id) => setSelectedProvince(id)}
            listingCounts={listingCounts}
            onExploreListings={(provName, capital) => handleDestinationSelect(provName || capital)}
          />
        </section>

      </div>
    </main>
  );
}
