import React from 'react';
import { Star, Heart, Tag } from 'lucide-react';
import { motion } from 'motion/react';
import { Link, useLocation } from 'react-router-dom';
import { SpecialOffer } from '../services/listingService';
import { formatPromotionBadgeLabel, getEffectiveListingOfferPrice } from '../utils/pricingEngine';
import { useOptionalSearch } from '../context/SearchContext';
import { sanitizeSearchDateRange } from '../utils/minimumStay';
import { withTravelGroup } from '../utils/tripPlan';

import {
  buildImageSrcSet,
  ImageStorageMetadata,
  ImageVariantsMap,
  resolveListingImageUrl,
} from '../services/imageOptimizationService';

interface ListingCardProps {
  id: string;
  title: string;
  location: string;
  price: number;
  rating: number;
  image: string;
  imageVariants?: ImageVariantsMap | null;
  imageMetadata?: ImageStorageMetadata[];
  distance?: string;
  dates?: string;
  residenceType?: string;
  specialOffer?: SpecialOffer | null;
}

const ListingCard: React.FC<ListingCardProps> = ({ 
  id, 
  title, 
  location, 
  price, 
  rating, 
  image, 
  imageVariants,
  imageMetadata,
  distance, 
  dates,
  residenceType,
  specialOffer
}) => {
  const search = useOptionalSearch();
  const carriedDates = sanitizeSearchDateRange({
    checkIn: search?.filters.checkIn,
    checkOut: search?.filters.checkOut,
  });
  const detailUrl = carriedDates.isExplicitValid
    ? `/listing/${id}?checkIn=${encodeURIComponent(carriedDates.checkIn)}&checkOut=${encodeURIComponent(carriedDates.checkOut)}`
    : `/listing/${id}`;

  const { search: currentSearch } = useLocation();

  const pricing = getEffectiveListingOfferPrice({ price, specialOffer });
  const hasActiveDeal = pricing.hasActiveOffer;
  const offer = hasActiveDeal ? specialOffer : null;
  const promoBadgeLabel = formatPromotionBadgeLabel(pricing.evaluation);

  const effectiveVariants = imageVariants || imageMetadata?.[0]?.variants || null;
  const preferredImage = resolveListingImageUrl(
    {
      url: image,
      variants: effectiveVariants ?? undefined,
      imageMetadata,
    },
    'card'
  );
  const candidateImages = React.useMemo(() => {
    const rawCandidates = [
      preferredImage,
      image,
      effectiveVariants?.gallery,
      effectiveVariants?.full,
      effectiveVariants?.thumbnail,
    ];
    const seen = new Set<string>();
    const list: string[] = [];
    for (const c of rawCandidates) {
      if (typeof c === 'string') {
        const trimmed = c.trim();
        if (trimmed && !seen.has(trimmed)) {
          seen.add(trimmed);
          list.push(trimmed);
        }
      }
    }
    return list;
  }, [preferredImage, image, effectiveVariants]);

  const [fallbackIndex, setFallbackIndex] = React.useState(0);
  React.useEffect(() => {
    setFallbackIndex(0);
  }, [preferredImage, image]);

  const activeImageSrc = candidateImages[fallbackIndex] || '';
  const activeSrcSet = fallbackIndex === 0 ? buildImageSrcSet(effectiveVariants) : undefined;
  const hasValidImage = Boolean(activeImageSrc);
  const hasRating = typeof rating === 'number' && rating > 0;

  return (
    <motion.div 
      initial={{ opacity: 0, y: 20 }}
      animate={{ opacity: 1, y: 0 }}
      whileHover={{ y: -4 }}
      className="group cursor-pointer"
    >
      <Link to={withTravelGroup(detailUrl, currentSearch)}>
        <div className="relative aspect-square overflow-hidden rounded-xl mb-3 bg-gray-100">
          {hasValidImage ? (
            <img 
              src={activeImageSrc}
              srcSet={activeSrcSet}
              sizes={activeSrcSet ? '(max-width: 640px) 100vw, (max-width: 1024px) 50vw, 25vw' : undefined}
              alt={title} 
              loading="lazy"
              decoding="async"
              className="object-cover w-full h-full group-hover:scale-105 transition-transform duration-300"
              referrerPolicy="no-referrer"
              onError={() => setFallbackIndex((prev) => prev + 1)}
            />
          ) : (
            <div className="w-full h-full flex flex-col items-center justify-center bg-gradient-to-br from-emerald-50 to-gray-100 text-gray-400 p-4 text-center">
              <Tag size={28} className="text-emerald-500/50 mb-1.5" />
              <span className="text-[11px] font-medium text-gray-500">No photo uploaded</span>
            </div>
          )}
          
          {/* Top Left: Residence Type Badge */}
          {residenceType && (
            <span className="absolute top-3 left-3 bg-white/90 backdrop-blur-xs text-gray-800 text-[11px] font-bold px-2.5 py-1 rounded-full shadow-xs capitalize">
              {residenceType}
            </span>
          )}

          {/* Top Right: Special Offer Badge if Active */}
          {hasActiveDeal && offer && (
            <div className="absolute top-3 right-12 bg-gradient-to-r from-emerald-600 to-teal-700 text-white text-[10px] font-extrabold px-2.5 py-1 rounded-full shadow-md flex items-center gap-1">
              <Tag size={10} />
              <span>{pricing.offerName || promoBadgeLabel || 'SPECIAL RATE'}</span>
            </div>
          )}

          <button 
            className="absolute top-3 right-3 text-white/80 hover:text-[#009A60] transition-colors" 
            onClick={(e) => e.preventDefault()}
          >
            <Heart size={22} fill="rgba(0,0,0,0.3)" />
          </button>
        </div>
        
        <div className="flex justify-between items-start">
          <h3 className="font-semibold text-gray-900 truncate pr-2">{location}</h3>
          {hasRating && (
            <div className="flex items-center gap-1 shrink-0">
              <Star size={14} fill="currentColor" className="text-gray-900" />
              <span className="text-sm text-gray-900">{rating.toFixed(1)}</span>
            </div>
          )}
        </div>
        
        <p className="text-gray-500 text-sm truncate">{title}</p>
        <p className="text-gray-500 text-xs mt-0.5">{dates || 'Check availability'}</p>
        
        {/* Pricing line: Strikethrough if active special offer */}
        {hasActiveDeal ? (
          <div className="mt-1.5 flex items-baseline gap-2 flex-wrap">
            <span className="line-through text-gray-400 text-xs font-medium">
              MZN {(pricing.originalPrice ?? 0).toLocaleString()}
            </span>
            <span className="font-extrabold text-emerald-700 text-base">
              MZN {(pricing.currentPrice ?? 0).toLocaleString()}
            </span>
            {promoBadgeLabel && (
              <span className="text-[10px] font-extrabold text-white bg-[#009A60] px-1.5 py-0.5 rounded">
                {promoBadgeLabel}
              </span>
            )}
            <span className="text-gray-600 text-xs">/ night</span>
          </div>
        ) : (
          <p className="mt-1.5">
            <span className="font-semibold text-gray-900">MZN {(pricing.currentPrice ?? 0).toLocaleString()}</span>
            <span className="text-gray-900 text-sm"> / night</span>
          </p>
        )}
      </Link>
    </motion.div>
  );
}

export default ListingCard;
