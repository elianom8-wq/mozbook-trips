import React, { useEffect, useState, useMemo } from 'react';
import { Link } from 'react-router-dom';
import { 
  Building2, 
  Palmtree, 
  Home as HomeIcon, 
  Tent, 
  Compass, 
  Sparkles,
  MapPin,
  Building,
  Trees,
  LayoutGrid,
  Search,
  X,
  SlidersHorizontal,
  Calendar,
  Users
} from 'lucide-react';
import ListingCard from '../components/ListingCard';
import { Listing, subscribeToListings } from '../services/listingService';
import { resolveListingImageUrl } from '../services/imageOptimizationService';
import { useSearch } from '../context/SearchContext';
import { permissionService } from '../services/permissionService';
import PermissionPromptModal from '../components/PermissionPromptModal';
import { Navigation, AlertCircle, RefreshCw } from 'lucide-react';
import { getDisplayAvailabilityText } from '../utils/minimumStay';

// Approximate coordinates for regional centers when listing coords are absent
const CITY_COORDS: Record<string, { lat: number; lng: number }> = {
  'maputo': { lat: -25.9692, lng: 32.5732 },
  'tofo': { lat: -23.8567, lng: 35.5458 },
  'inhambane': { lat: -23.8650, lng: 35.3833 },
  'ponta do ouro': { lat: -26.8436, lng: 32.8872 },
  'vilankulo': { lat: -22.0167, lng: 35.3167 },
  'gorongosa': { lat: -18.7622, lng: 34.3644 },
  'namaacha': { lat: -25.9754, lng: 32.0298 },
  'bilene': { lat: -25.2652, lng: 33.2458 },
  'pemba': { lat: -12.9732, lng: 40.5178 },
};

function getDistanceKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6371; // Earth radius in km
  const dLat = (lat2 - lat1) * (Math.PI / 180);
  const dLon = (lon2 - lon1) * (Math.PI / 180);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(lat1 * (Math.PI / 180)) * Math.cos(lat2 * (Math.PI / 180)) *
    Math.sin(dLon / 2) * Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return Math.round(R * c);
}

const CATEGORIES = [
  { id: 'all', label: 'All Stays', icon: Compass },
  { id: 'beachfront residence', label: 'Beachfront', icon: Palmtree },
  { id: 'city residence', label: 'City Residence', icon: Building },
  { id: 'normal residence', label: 'Normal Residence', icon: HomeIcon },
  { id: 'studio apartment', label: 'Studio Apartment', icon: LayoutGrid },
  { id: 'country residence', label: 'Country Residence', icon: Trees },
  { id: 'lodge', label: 'Safari & Eco Lodges', icon: Building2 },
  { id: 'apartment home residence', label: 'Apartment Homes', icon: HomeIcon },
  { id: 'outdoor residence', label: 'Outdoor Glamping', icon: Tent },
];

export default function Home() {
  const [selectedCategory, setSelectedCategory] = useState<string>('all');
  const [listings, setListings] = useState<Listing[]>([]);
  const [loading, setLoading] = useState(true);
  const [listingsError, setListingsError] = useState<string | null>(null);
  const [subscriptionNonce, setSubscriptionNonce] = useState(0);
  const { filters, isSearchActive, clearFilters, openSearchTab, totalGuests } = useSearch();

  // Location / "What's Around You?" State
  const [userCoords, setUserCoords] = useState<{ lat: number; lng: number } | null>(null);
  const [isLocating, setIsLocating] = useState(false);
  const [locationError, setLocationError] = useState<string | null>(null);
  const [showLocationPrompt, setShowLocationPrompt] = useState(false);
  const [isNearMeActive, setIsNearMeActive] = useState(false);

  useEffect(() => {
    setLoading(true);
    setListingsError(null);
    // Realtime lightweight subscription to genuine published Firestore listings only
    const unsubscribe = subscribeToListings(
      (dbListings) => {
        setListings(dbListings);
        setListingsError(null);
        setLoading(false);
      },
      {
        lightweight: true,
        cacheTtlMs: 60_000,
        forceRefresh: subscriptionNonce > 0,
        onError: () => {
          setListingsError('We could not load available stays right now. Please try again shortly.');
          setLoading(false);
        },
      }
    );

    return () => unsubscribe();
  }, [subscriptionNonce]);

  const handleAroundYouClick = () => {
    setLocationError(null);
    if (isNearMeActive) {
      setIsNearMeActive(false);
      return;
    }

    const isGranted = permissionService.isGranted('location');
    const hasSolicited = permissionService.hasBeenSolicited('location');

    if (isGranted) {
      executeLocationDetect();
    } else if (!hasSolicited) {
      setShowLocationPrompt(true);
    } else {
      executeLocationDetect();
    }
  };

  const executeLocationDetect = async () => {
    setIsLocating(true);
    setLocationError(null);
    const res = await permissionService.requestLocation();
    setIsLocating(false);
    if (res.success && res.coords) {
      setUserCoords(res.coords);
      setIsNearMeActive(true);
    } else {
      setIsNearMeActive(false);
      setLocationError(res.error || 'Location access was denied. You can manually browse or select any region below.');
    }
  };

  const filteredListings = listings.filter((l) => {
    // Category match
    if (selectedCategory !== 'all') {
      const match = (
        l.residenceType === selectedCategory ||
        l.category?.toLowerCase() === selectedCategory.toLowerCase()
      );
      if (!match) return false;
    }

    // Destination match
    if (filters.destination.trim()) {
      const q = filters.destination.trim().toLowerCase();
      const matchesDest = (
        (l.city && l.city.toLowerCase().includes(q)) ||
        (l.province && l.province.toLowerCase().includes(q)) ||
        (l.location && l.location.toLowerCase().includes(q)) ||
        (l.title && l.title.toLowerCase().includes(q)) ||
        (l.description && l.description.toLowerCase().includes(q))
      );
      if (!matchesDest) return false;
    }

    // Guest capacity match
    if (totalGuests > 0) {
      if (l.maxGuests !== undefined && l.maxGuests < totalGuests) {
        return false;
      }
    }

    return true;
  });

  // When "What's Around You" is active, sort listings by proximity
  const displayedListings = useMemo(() => {
    if (!isNearMeActive || !userCoords) {
      return filteredListings;
    }

    return [...filteredListings].sort((a, b) => {
      const aCoords = a.coordinates || (a.city ? CITY_COORDS[a.city.toLowerCase()] : undefined);
      const bCoords = b.coordinates || (b.city ? CITY_COORDS[b.city.toLowerCase()] : undefined);

      const aDist = aCoords ? getDistanceKm(userCoords.lat, userCoords.lng, aCoords.lat, aCoords.lng) : 99999;
      const bDist = bCoords ? getDistanceKm(userCoords.lat, userCoords.lng, bCoords.lat, bCoords.lng) : 99999;

      return aDist - bDist;
    });
  }, [filteredListings, isNearMeActive, userCoords]);

  return (
    <main className="max-w-7xl mx-auto px-4 md:px-8 py-8 pb-32 md:pb-36">
      {/* Category Pills Bar */}
      <div className="flex items-center justify-between gap-4 pb-4 mb-6 border-b border-gray-100">
        <div className="flex items-center gap-6 overflow-x-auto no-scrollbar py-2">
          {CATEGORIES.map((cat) => {
            const Icon = cat.icon;
            const isSelected = selectedCategory === cat.id;
            return (
              <button
                key={cat.id}
                onClick={() => setSelectedCategory(cat.id)}
                className={`flex flex-col items-center gap-2 pb-2 px-1 min-w-fit cursor-pointer border-b-2 transition-all ${
                  isSelected
                    ? 'border-gray-900 text-gray-900 font-semibold'
                    : 'border-transparent text-gray-500 hover:text-gray-800 hover:border-gray-300'
                }`}
              >
                <Icon size={22} className={isSelected ? 'text-gray-900' : 'text-gray-500'} />
                <span className="text-xs tracking-tight whitespace-nowrap">{cat.label}</span>
              </button>
            );
          })}
        </div>
      </div>

      {/* Location Access Denied or Error Notification (Non-blocking) */}
      {locationError && (
        <div className="mb-6 p-4 bg-amber-50 border border-amber-200 rounded-2xl flex flex-col sm:flex-row sm:items-center justify-between gap-3 shadow-xs">
          <div className="flex items-start gap-3">
            <AlertCircle size={18} className="text-amber-600 shrink-0 mt-0.5" />
            <div>
              <p className="text-xs font-bold text-amber-900">
                Location access was denied or unavailable
              </p>
              <p className="text-[11px] text-amber-700 mt-0.5">
                MozBook continues functioning normally. You can manually browse all stays below or search for specific destinations.
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2 self-end sm:self-center">
            <button
              type="button"
              onClick={executeLocationDetect}
              className="px-3 py-1.5 bg-amber-600 hover:bg-amber-700 text-white rounded-xl text-xs font-semibold transition-colors cursor-pointer"
            >
              Retry GPS
            </button>
            <button
              type="button"
              onClick={() => setLocationError(null)}
              className="px-3 py-1.5 text-amber-800 hover:text-amber-950 text-xs font-semibold"
            >
              Dismiss
            </button>
          </div>
        </div>
      )}

      {/* Near Me Active Banner */}
      {isNearMeActive && userCoords && (
        <div className="mb-6 p-4 bg-emerald-50 border border-emerald-200 rounded-2xl flex flex-col sm:flex-row sm:items-center justify-between gap-3 shadow-xs">
          <div className="flex items-center gap-3">
            <div className="p-2 bg-[#009A60] text-white rounded-xl">
              <Navigation size={16} />
            </div>
            <div>
              <p className="text-xs font-bold text-emerald-950">
                Showing stays closest to your current location
              </p>
              <p className="text-[11px] text-emerald-800 mt-0.5">
                Sorted by proximity from GPS coordinates ({userCoords.lat}, {userCoords.lng})
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => setIsNearMeActive(false)}
            className="px-3.5 py-1.5 bg-white border border-emerald-300 hover:bg-emerald-100 text-emerald-900 rounded-xl text-xs font-bold transition-colors cursor-pointer self-start sm:self-center"
          >
            Reset to All Regions
          </button>
        </div>
      )}

      {/* Active Search Filter Banner */}
      {isSearchActive && (
        <div className="mb-8 p-4 bg-[#e6f7f0] border border-[#a4e4c7] rounded-2xl flex flex-col sm:flex-row sm:items-center justify-between gap-3 shadow-xs">
          <div className="flex items-center gap-3">
            <div className="p-2.5 bg-[#009A60] text-white rounded-xl shadow-xs">
              <Search size={18} strokeWidth={2.5} />
            </div>
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-bold text-sm text-gray-900">
                  {filters.destination.trim() ? `Stays in "${filters.destination}"` : 'All Stays in Mozambique'}
                </span>
                {totalGuests > 0 && (
                  <span className="inline-flex items-center gap-1 text-xs font-semibold px-2 py-0.5 rounded-full bg-white text-gray-700 border border-gray-200">
                    <Users size={12} />
                    {totalGuests} guest{totalGuests > 1 ? 's' : ''}
                  </span>
                )}
                {(filters.datePreset || filters.checkIn) && (
                  <span className="inline-flex items-center gap-1 text-xs font-semibold px-2 py-0.5 rounded-full bg-white text-gray-700 border border-gray-200">
                    <Calendar size={12} />
                    {filters.datePreset || `${filters.checkIn} to ${filters.checkOut || 'open'}`}
                  </span>
                )}
              </div>
              <p className="text-xs text-gray-600 mt-0.5">
                Showing {filteredListings.length} {filteredListings.length === 1 ? 'residence' : 'residences'} matching your search
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2 self-start sm:self-center">
            <button
              type="button"
              onClick={() => openSearchTab('where')}
              className="px-3.5 py-1.5 bg-white border border-[#a4e4c7] text-[#009A60] hover:bg-[#d5f3e5] rounded-xl text-xs font-bold transition-colors cursor-pointer shadow-2xs"
            >
              Modify search
            </button>
            <button
              type="button"
              onClick={clearFilters}
              className="px-3 py-1.5 text-gray-600 hover:text-gray-900 rounded-xl text-xs font-semibold hover:underline cursor-pointer flex items-center gap-1"
            >
              <X size={14} />
              <span>Clear filters</span>
            </button>
          </div>
        </div>
      )}

      {loading ? (
        <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-x-6 gap-y-10">
          {[1, 2, 3, 4, 5, 6, 7, 8].map((i) => (
            <div key={i} className="animate-pulse">
              <div className="aspect-square bg-gray-200 rounded-xl mb-3"></div>
              <div className="h-4 bg-gray-200 rounded w-3/4 mb-2"></div>
              <div className="h-4 bg-gray-200 rounded w-1/2"></div>
            </div>
          ))}
        </div>
      ) : listingsError ? (
        <div className="py-16 text-center space-y-4">
          <div className="w-16 h-16 bg-amber-50 rounded-full flex items-center justify-center mx-auto text-amber-600 border border-amber-200">
            <AlertCircle size={32} />
          </div>
          <h3 className="text-lg font-bold text-gray-900">Unable to load stays right now</h3>
          <p className="text-sm text-gray-500 max-w-md mx-auto">{listingsError}</p>
          <button
            type="button"
            onClick={() => setSubscriptionNonce((n) => n + 1)}
            className="inline-flex items-center gap-2 px-5 py-2.5 bg-[#009A60] hover:bg-[#008250] text-white text-sm font-semibold rounded-xl shadow-sm transition-colors cursor-pointer"
          >
            <RefreshCw size={15} />
            <span>Retry</span>
          </button>
        </div>
      ) : displayedListings.length === 0 ? (
        <div className="py-16 text-center space-y-4">
          <div className="w-16 h-16 bg-[#e6f7f0] rounded-full flex items-center justify-center mx-auto text-[#009A60]">
            <Compass size={32} />
          </div>
          <h3 className="text-lg font-bold text-gray-900">
            {isNearMeActive
              ? 'No stays found close to your location'
              : isSearchActive
              ? 'No residences match your search'
              : 'No residences found in this category'}
          </h3>
          <p className="text-sm text-gray-500 max-w-md mx-auto">
            {isNearMeActive
              ? 'We couldn\'t detect stays immediately within your vicinity. Try browsing all Mozambique regions below.'
              : isSearchActive
              ? `We couldn't find any stays matching "${filters.destination || 'your filters'}". Try clearing your search or browsing all regions.`
              : 'Be the first host to list a stay in this category on MozBook!'}
          </p>
          <div className="flex items-center justify-center gap-3 pt-2">
            {isNearMeActive && (
              <button
                type="button"
                onClick={() => setIsNearMeActive(false)}
                className="px-5 py-2.5 bg-gray-900 text-white text-sm font-semibold rounded-xl hover:bg-gray-800 shadow-sm transition-colors cursor-pointer"
              >
                Show All Regions
              </button>
            )}
            {isSearchActive && !isNearMeActive && (
              <button
                type="button"
                onClick={clearFilters}
                className="px-5 py-2.5 bg-gray-900 text-white text-sm font-semibold rounded-xl hover:bg-gray-800 shadow-sm transition-colors cursor-pointer"
              >
                Clear search filters
              </button>
            )}
            <Link
              to="/partner"
              className="inline-block px-5 py-2.5 bg-[#009A60] text-white text-sm font-semibold rounded-xl hover:bg-[#008250] shadow-sm transition-colors"
            >
              Become a Partner
            </Link>
          </div>
        </div>
      ) : (
        <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-x-6 gap-y-10">
          {displayedListings.map((listing) => {
            const cardImage = resolveListingImageUrl(listing, 'card') || (listing as any).image || '';
            const cardVariants = listing.primaryImageVariants || listing.imageMetadata?.[0]?.variants;
            return (
              <ListingCard 
                key={listing.id} 
                id={listing.id!}
                title={listing.title}
                location={listing.location}
                price={listing.price}
                rating={listing.rating}
                image={cardImage}
                imageVariants={cardVariants}
                imageMetadata={listing.imageMetadata}
                dates={getDisplayAvailabilityText(listing)}
                residenceType={listing.residenceType}
                specialOffer={listing.specialOffer}
              />
            );
          })}
        </div>
      )}

      {/* Location Permission Prompt Modal */}
      {showLocationPrompt && (
        <PermissionPromptModal
          isOpen={showLocationPrompt}
          type="location"
          title="Allow MozBook to Access Location?"
          rationale="Allow location access so MozBook can show what's around you and help you find nearby stays, activities and places."
          detail="MozBook uses your device GPS only when you ask to find what's around you. We never track your location continuously in the background."
          onClose={() => setShowLocationPrompt(false)}
          onGranted={(data) => {
            setShowLocationPrompt(false);
            if (data?.coords) {
              setUserCoords(data.coords);
              setIsNearMeActive(true);
            } else {
              executeLocationDetect();
            }
          }}
          onDenied={(err) => {
            setShowLocationPrompt(false);
            setLocationError(err || 'Location access was denied. You can manually browse or select any region below.');
          }}
        />
      )}
    </main>
  );
}
