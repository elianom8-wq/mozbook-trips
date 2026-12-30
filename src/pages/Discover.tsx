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
  Sparkles,
  Navigation,
  RefreshCw,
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
import { Listing, subscribeToListings } from '../services/listingService';
import { resolveListingImageUrl } from '../services/imageOptimizationService';
import { ActivityTrip } from '../types/activityTrip';
import { getActivitiesTrips } from '../services/activityTripService';
import { fetchDiscoverFeed } from '../services/discoverService';
import { permissionService } from '../services/permissionService';
import {
  buildDiscoverItems,
  Coords,
  filterByProvince,
  PopularityMap,
  selectDeals,
  selectFeaturedExperiences,
  selectHiddenGems,
  selectTopDestinations,
  selectTrending,
} from '../utils/discoverSections';
import { useSearch } from '../context/SearchContext';
import ListingCard from '../components/ListingCard';
import MozambiqueInteractiveMap from '../components/MozambiqueInteractiveMap';
import PermissionPromptModal from '../components/PermissionPromptModal';
import {
  DealCard,
  DestinationCard,
  FeaturedExperienceCard,
  HiddenGemCard,
  TrendingExperienceCard,
} from '../components/DiscoverCards';
import { getDisplayAvailabilityText } from '../utils/minimumStay';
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

function SectionHeading({
  icon,
  tone,
  title,
  subtitle,
  action,
}: {
  icon: React.ReactNode;
  tone: string;
  title: string;
  subtitle: string;
  action?: React.ReactNode;
}) {
  return (
    <div className="flex items-center justify-between gap-4 mb-6">
      <div className="flex items-center gap-2.5">
        <div className={`p-2 rounded-xl ${tone}`}>{icon}</div>
        <div>
          <h2 className="text-2xl font-black text-gray-900 tracking-tight">{title}</h2>
          <p className="text-xs text-gray-500">{subtitle}</p>
        </div>
      </div>
      {action}
    </div>
  );
}

const sectionLinkClass =
  'text-xs font-bold text-[#009A60] hover:text-[#008250] flex items-center gap-1 shrink-0 cursor-pointer';

export default function Discover() {
  const navigate = useNavigate();
  const [searchParams, setSearchSearchParams] = useSearchParams();
  const { filters, updateFilters } = useSearch();

  // State
  const [listings, setListings] = useState<Listing[]>([]);
  const [activities, setActivities] = useState<ActivityTrip[]>([]);
  const [eateries, setEateries] = useState<EateryItem[]>([]);
  const [popularity, setPopularity] = useState<PopularityMap>({});
  const [loadingInventory, setLoadingInventory] = useState(true);
  const [listingsError, setListingsError] = useState<string | null>(null);
  const [listingSubNonce, setListingSubNonce] = useState(0);
  const [loadingEateries, setLoadingEateries] = useState(false);
  const [eateryError, setEateryError] = useState<string | null>(null);

  // Traveller location, used to bring nearby deals and gems forward
  const [userCoords, setUserCoords] = useState<Coords | null>(null);
  const [isLocating, setIsLocating] = useState(false);
  const [locationError, setLocationError] = useState<string | null>(null);
  const [showLocationPrompt, setShowLocationPrompt] = useState(false);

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

  // 1. Load inventory from the shared server feed. If the server cannot answer, read Firestore directly.
  useEffect(() => {
    let isMounted = true;
    let unsubscribe: (() => void) | null = null;
    const controller = new AbortController();
    setLoadingInventory(true);
    setListingsError(null);

    const loadFailedMessage = 'We could not reach our listings just now. Please try again in a little while.';

    const loadDirectly = () => {
      getActivitiesTrips({ status: 'published' })
        .then((acts) => {
          if (isMounted) setActivities(acts || []);
        })
        .catch((err) => console.warn('Could not load experiences for Discover:', err));

      unsubscribe = subscribeToListings(
        (data) => {
          setListings(data || []);
          // The server feed already failed, so an empty result here means "unreachable", not "nothing published".
          setListingsError(data?.length ? null : loadFailedMessage);
          setLoadingInventory(false);
        },
        {
          lightweight: true,
          maxResults: 100,
          cacheTtlMs: 60_000,
          forceRefresh: listingSubNonce > 0,
          onError: () => {
            setListingsError(loadFailedMessage);
            setLoadingInventory(false);
          },
        }
      );
    };

    fetchDiscoverFeed(controller.signal)
      .then((feed) => {
        if (!isMounted) return;
        setListings(feed.listings);
        setActivities(feed.activities);
        setPopularity(feed.popularity);
        setLoadingInventory(false);
      })
      .catch((err) => {
        if (!isMounted) return;
        console.warn('Discover feed unavailable, reading directly:', err);
        loadDirectly();
      });

    return () => {
      isMounted = false;
      controller.abort();
      unsubscribe?.();
    };
  }, [listingSubNonce]);

  // 2. Traveller location: automatic only when permission was already given, otherwise on request
  const detectLocation = useCallback(async () => {
    setIsLocating(true);
    setLocationError(null);
    const res = await permissionService.requestLocation();
    setIsLocating(false);
    if (res.success && res.coords) {
      setUserCoords(res.coords);
    } else {
      setLocationError(res.error || 'Your location is unavailable. You can pick a province instead.');
    }
  }, []);

  useEffect(() => {
    if (permissionService.isGranted('location')) detectLocation();
  }, [detectLocation]);

  const handleUseLocation = () => {
    if (!permissionService.isGranted('location') && !permissionService.hasBeenSolicited('location')) {
      setShowLocationPrompt(true);
    } else {
      detectLocation();
    }
  };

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

  // Sections. Ranking rules live in utils/discoverSections.
  const allItems = useMemo(
    () => buildDiscoverItems({ listings, activities, popularity, userCoords }),
    [listings, activities, popularity, userCoords]
  );
  const items = useMemo(() => filterByProvince(allItems, selectedProvince), [allItems, selectedProvince]);

  const trending = useMemo(() => selectTrending(items), [items]);
  const topDestinations = useMemo(() => selectTopDestinations(items), [items]);
  const hiddenGems = useMemo(() => selectHiddenGems(items, trending.map((item) => item.key)), [items, trending]);
  const featuredExperiences = useMemo(() => selectFeaturedExperiences(items), [items]);
  const deals = useMemo(() => selectDeals(items), [items]);
  const hasBookedTrending = trending.some((item) => item.popularity > 0);

  const selectedCategoryListings = useCallback(
    (categoryId: string) =>
      items.filter(
        (item) =>
          item.kind === 'stay' &&
          (categoryId === 'all' ||
            item.listing.residenceType === categoryId ||
            item.listing.category === categoryId)
      ).length,
    [items]
  );

  // Helper to navigate preserving Search / Travel Companion context while clearing stale dates
  const handleDestinationSelect = (destinationName: string) => {
    updateFilters({ destination: destinationName, checkIn: '', checkOut: '', datePreset: '' });
    navigate(`/?destination=${encodeURIComponent(destinationName)}`);
  };

  const handleTopDestinationSelect = (dest: { searchCity: string; staysCount: number }) => {
    if (dest.staysCount > 0) {
      handleDestinationSelect(dest.searchCity);
    } else {
      navigate(`/trips?city=${encodeURIComponent(dest.searchCity)}`);
    }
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

  // Province-level stay counts for the map
  const listingCounts = useMemo(() => {
    const counts: Record<string, number> = {};
    MOZAMBIQUE_PROVINCES.forEach((p) => {
      counts[p.id] = filterByProvince(allItems, p.id).filter((item) => item.kind === 'stay').length;
    });
    return counts;
  }, [allItems]);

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

        {listingsError ? (
          <section className="p-10 bg-white border border-amber-200 rounded-2xl text-center">
            <AlertCircle size={32} className="mx-auto text-amber-600 mb-2" />
            <h2 className="font-bold text-gray-900 text-base">Stays and trips are not loading right now</h2>
            <p className="text-xs text-gray-500 mt-1 max-w-md mx-auto">{listingsError}</p>
            <button
              type="button"
              onClick={() => setListingSubNonce((n) => n + 1)}
              className="mt-4 px-4 py-2 bg-[#009A60] hover:bg-[#008250] text-white rounded-xl text-xs font-bold cursor-pointer"
            >
              Try again
            </button>
          </section>
        ) : (
        <>
        {/* ================================================================= */}
        {/* 1. TRENDING NOW */}
        {/* ================================================================= */}
        <section id="trending-now">
          <SectionHeading
            icon={<TrendingUp size={20} />}
            tone="bg-emerald-100 text-[#009A60]"
            title="Trending Now"
            subtitle={
              hasBookedTrending
                ? 'Stays, activities and trips travellers are booking most'
                : 'Stays, activities and trips to start with in Mozambique'
            }
            action={
              <Link to="/" className={sectionLinkClass}>
                <span>View all stays</span>
                <ChevronRight size={14} />
              </Link>
            }
          />

          {loadingInventory ? (
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-6 animate-pulse">
              {[1, 2, 3, 4].map((i) => (
                <div key={i} className="h-72 bg-gray-200 rounded-2xl"></div>
              ))}
            </div>
          ) : trending.length > 0 ? (
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-6">
              {trending.map((item) => {
                if (item.kind === 'experience') return <TrendingExperienceCard key={item.key} item={item} />;
                const { listing } = item;
                return (
                  <ListingCard
                    key={item.key}
                    id={item.id}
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
                );
              })}
            </div>
          ) : (
            <div className="p-8 bg-white border border-gray-200 rounded-2xl text-center">
              <Compass size={32} className="mx-auto text-gray-400 mb-2" />
              <h3 className="font-bold text-gray-900 text-sm">
                {selectedProvince !== 'all' ? `Nothing published in ${selectedProvince} yet` : 'Nothing published yet'}
              </h3>
              <p className="text-xs text-gray-500 mt-1 max-w-md mx-auto">
                {selectedProvince !== 'all'
                  ? 'Have a look at what is available in the rest of the country.'
                  : 'Stays, activities and trips appear here as soon as partners publish them.'}
              </p>
              {selectedProvince !== 'all' && (
                <button
                  type="button"
                  onClick={() => setSelectedProvince('all')}
                  className="mt-4 px-4 py-2 bg-gray-900 text-white rounded-xl text-xs font-bold cursor-pointer"
                >
                  Show all Mozambique
                </button>
              )}
            </div>
          )}
        </section>

        {/* Sections below appear only when real inventory qualifies for them. */}

        {/* 2. TOP DESTINATIONS */}
        {topDestinations.length > 0 && (
          <section id="top-destinations">
            <SectionHeading
              icon={<MapPin size={20} />}
              tone="bg-blue-100 text-blue-600"
              title="Top Destinations"
              subtitle="Places across Mozambique with the best stays and experiences"
            />
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
              {topDestinations.map((dest) => (
                <DestinationCard key={dest.id} destination={dest} onSelect={() => handleTopDestinationSelect(dest)} />
              ))}
            </div>
          </section>
        )}

        {/* 3. HIDDEN GEMS */}
        {hiddenGems.length > 0 && (
          <section id="hidden-gems">
            <SectionHeading
              icon={<Sparkles size={20} />}
              tone="bg-amber-100 text-amber-700"
              title="Hidden Gems"
              subtitle="Lesser-known stays, activities and trips in popular areas"
            />
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
              {hiddenGems.map((item) => (
                <HiddenGemCard key={item.key} item={item} />
              ))}
            </div>
          </section>
        )}

        {/* 4. FEATURED EXPERIENCES */}
        {featuredExperiences.length > 0 && (
          <section id="featured-experiences">
            <SectionHeading
              icon={<Award size={20} />}
              tone="bg-purple-100 text-purple-700"
              title="Featured Experiences"
              subtitle="Safaris, multi-day trips and packages from travel companies"
              action={
                <Link to="/trips" className={sectionLinkClass}>
                  <span>Explore all trips</span>
                  <ChevronRight size={14} />
                </Link>
              }
            />
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
              {featuredExperiences.map((item) => (
                <FeaturedExperienceCard key={item.key} item={item} />
              ))}
            </div>
          </section>
        )}

        {/* 5. LAST-MINUTE DEALS */}
        {deals.length > 0 && (
          <section id="last-minute-deals">
            <SectionHeading
              icon={<Zap size={20} />}
              tone="bg-emerald-100 text-[#009A60]"
              title="Last-Minute Deals"
              subtitle={userCoords ? 'Closest to you first, then ending soonest' : 'Offers ending soonest first'}
              action={
                <button type="button" onClick={handleUseLocation} disabled={isLocating} className={sectionLinkClass}>
                  {isLocating ? <RefreshCw size={14} className="animate-spin" /> : <Navigation size={14} />}
                  <span>{isLocating ? 'Locating…' : userCoords ? 'Update location' : 'Show deals near me'}</span>
                </button>
              }
            />
            {locationError && (
              <p role="status" className="mb-4 text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded-xl px-4 py-2.5">
                {locationError}
              </p>
            )}
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-6">
              {deals.map((deal) => (
                <DealCard key={deal.key} deal={deal} />
              ))}
            </div>
          </section>
        )}
        </>
        )}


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
                      {listingsError || loadingInventory ? cat.count : `${count} stay${count === 1 ? '' : 's'}`}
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

      {showLocationPrompt && (
        <PermissionPromptModal
          isOpen={showLocationPrompt}
          type="location"
          title="Allow MozBook to Access Location?"
          rationale="Allow location access so MozBook can show the deals and places closest to you."
          detail="MozBook uses your device GPS only to sort what is around you. We never track your location continuously in the background."
          onClose={() => setShowLocationPrompt(false)}
          onGranted={(data) => {
            setShowLocationPrompt(false);
            if (data?.coords) {
              setUserCoords(data.coords);
            } else {
              detectLocation();
            }
          }}
          onDenied={(err) => {
            setShowLocationPrompt(false);
            setLocationError(err || 'Location access was denied. You can pick a province instead.');
          }}
        />
      )}
    </main>
  );
}
