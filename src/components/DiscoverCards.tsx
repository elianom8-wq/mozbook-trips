import React, { useState } from 'react';
import { Link } from 'react-router-dom';
import { ChevronRight, Compass, MapPin, Star, Tag } from 'lucide-react';
import {
  buildImageSrcSet,
  ImageVariantsMap,
  resolveListingImageUrl,
} from '../services/imageOptimizationService';
import { getEffectiveActivityOfferPrice } from '../services/activityTripService';
import { getEffectiveListingOfferPrice, formatPromotionBadgeLabel } from '../utils/pricingEngine';
import {
  DiscoverDeal,
  DiscoverDestination,
  DiscoverItem,
  formatDealDeadline,
  NEAR_KM,
} from '../utils/discoverSections';

export function discoverItemUrl(item: DiscoverItem): string {
  if (item.kind === 'stay') return `/listing/${item.id}`;
  return item.activity.type === 'dmc_package'
    ? `/packages/${item.id}`
    : `/trips?select=${encodeURIComponent(item.id)}`;
}

function itemImage(item: DiscoverItem): { src: string; variants?: ImageVariantsMap } {
  if (item.kind === 'stay') {
    return {
      src: resolveListingImageUrl(item.listing, 'card'),
      variants: item.listing.primaryImageVariants || item.listing.imageMetadata?.[0]?.variants,
    };
  }
  const { coverImage, imageMetadata, images } = item.activity;
  return {
    src: resolveListingImageUrl({ url: coverImage, imageMetadata, images }, 'card'),
    variants: imageMetadata?.[0]?.variants,
  };
}

function itemPrice(item: DiscoverItem) {
  const pricing =
    item.kind === 'stay'
      ? getEffectiveListingOfferPrice(item.listing)
      : getEffectiveActivityOfferPrice(item.activity);
  return { ...pricing, badge: formatPromotionBadgeLabel(pricing.evaluation), unit: priceUnit(item) };
}

function priceUnit(item: DiscoverItem): string {
  if (item.kind === 'stay') return 'per night';
  if (item.activity.pricingType === 'per_group') return 'per group';
  return item.activity.pricingType === 'per_person' ? 'per person' : 'per booking';
}

const mzn = (value: number) => `${(value ?? 0).toLocaleString()} MZN`;

function ItemPhoto({ item, sizes }: { item: DiscoverItem; sizes: string }) {
  const [broken, setBroken] = useState(false);
  const { src, variants } = itemImage(item);
  if (!src || broken) {
    const Icon = item.kind === 'stay' ? MapPin : Compass;
    return (
      <div className="w-full h-full flex flex-col items-center justify-center bg-gradient-to-br from-emerald-50 to-teal-100 text-[#009A60]">
        <Icon size={32} className="opacity-50 mb-1" />
        <span className="text-[11px] font-medium text-gray-500">No photo uploaded</span>
      </div>
    );
  }
  const srcSet = buildImageSrcSet(variants);
  return (
    <img
      src={src}
      srcSet={srcSet}
      sizes={srcSet ? sizes : undefined}
      alt={item.title}
      loading="lazy"
      decoding="async"
      referrerPolicy="no-referrer"
      className="w-full h-full object-cover group-hover:scale-105 transition-transform duration-300"
      onError={() => setBroken(true)}
    />
  );
}

/** Same shape as ListingCard, for activities and trips shown alongside stays. */
export const TrendingExperienceCard: React.FC<{ item: Extract<DiscoverItem, { kind: 'experience' }> }> = ({ item }) => {
  const price = itemPrice(item);
  return (
    <Link to={discoverItemUrl(item)} className="group block">
      <div className="relative aspect-square overflow-hidden rounded-xl mb-3 bg-gray-100">
        <ItemPhoto item={item} sizes="(max-width: 640px) 100vw, (max-width: 1024px) 50vw, 25vw" />
        <span className="absolute top-3 left-3 bg-white/90 backdrop-blur-xs text-gray-800 text-[11px] font-bold px-2.5 py-1 rounded-full shadow-xs">
          {item.activity.category || 'Experience'}
        </span>
      </div>
      <div className="flex justify-between items-start">
        <h3 className="font-semibold text-gray-900 truncate pr-2">{item.city || 'Mozambique'}</h3>
        {item.rating > 0 && (
          <div className="flex items-center gap-1 shrink-0">
            <Star size={14} fill="currentColor" className="text-gray-900" />
            <span className="text-sm text-gray-900">{item.rating.toFixed(1)}</span>
          </div>
        )}
      </div>
      <p className="text-gray-500 text-sm truncate">{item.title}</p>
      <p className="text-gray-500 text-xs mt-0.5">{item.activity.duration || 'Check availability'}</p>
      <p className="mt-1.5">
        {price.hasActiveOffer && (
          <span className="line-through text-gray-400 text-xs font-medium mr-2">{mzn(price.originalPrice)}</span>
        )}
        <span className="font-semibold text-gray-900">{mzn(price.currentPrice)}</span>
        <span className="text-gray-900 text-sm"> / {price.unit.replace('per ', '')}</span>
      </p>
    </Link>
  );
};

export const DestinationCard: React.FC<{ destination: DiscoverDestination; onSelect: () => void }> = ({
  destination: dest,
  onSelect,
}) => {
  const counts = [
    dest.staysCount > 0 && `${dest.staysCount} stay${dest.staysCount === 1 ? '' : 's'}`,
    dest.experiencesCount > 0 && `${dest.experiencesCount} experience${dest.experiencesCount === 1 ? '' : 's'}`,
  ]
    .filter(Boolean)
    .join(' · ');
  return (
    <button
      type="button"
      onClick={onSelect}
      className="group text-left bg-white border border-gray-200 rounded-2xl overflow-hidden hover:shadow-xl transition-all cursor-pointer flex flex-col"
    >
      <div className="relative w-full aspect-[16/10] overflow-hidden bg-gray-100">
        <ItemPhoto item={dest.cover} sizes="(max-width: 768px) 100vw, (max-width: 1024px) 50vw, 33vw" />
        <div className="absolute inset-0 bg-gradient-to-t from-black/70 via-black/20 to-transparent"></div>
        <span className="absolute top-3 left-3 px-2.5 py-1 bg-white/90 backdrop-blur-xs text-gray-900 rounded-full text-[10px] font-bold">
          {dest.province}
        </span>
        {dest.tag && (
          <span className="absolute top-3 right-3 px-2.5 py-1 bg-blue-600/90 text-white rounded-full text-[10px] font-extrabold">
            {dest.tag}
          </span>
        )}
        <h3 className="absolute bottom-3 left-3 right-3 text-white text-lg font-black leading-tight drop-shadow-sm">
          {dest.name}
        </h3>
      </div>
      <div className="p-5 w-full flex-1 flex flex-col justify-between">
        <p className="text-xs text-gray-600 leading-relaxed">
          {dest.description || `Stays and experiences in ${dest.name}.`}
        </p>
        <div className="mt-4 pt-3 border-t border-gray-100 flex items-center justify-between">
          <span className="text-[11px] font-semibold text-[#009A60]">{counts}</span>
          <ChevronRight size={14} className="text-[#009A60] group-hover:translate-x-1 transition-transform" />
        </div>
      </div>
    </button>
  );
};

/** Positions are often only a town centre, so short distances are not worth quoting exactly. */
function nearLabel(item: DiscoverItem): string | null {
  if (item.distanceKm === null || item.distanceKm > NEAR_KM) return null;
  return item.distanceKm < 10 ? 'near you' : `about ${item.distanceKm} km away`;
}

function gemFacts(item: DiscoverItem): string {
  const guests =
    item.kind === 'stay' ? Number(item.listing.maxGuests) || 0 : Number(item.activity.maxGuests) || 0;
  const facts =
    item.kind === 'stay'
      ? [item.listing.bedrooms ? `${item.listing.bedrooms} bedroom${item.listing.bedrooms === 1 ? '' : 's'}` : '']
      : [item.activity.duration];
  if (guests > 0) facts.push(`up to ${guests} guests`);
  facts.push(nearLabel(item) || '');
  return facts.filter(Boolean).join(' · ');
}

export const HiddenGemCard: React.FC<{ item: DiscoverItem }> = ({ item }) => {
  const price = itemPrice(item);
  const text =
    item.kind === 'stay'
      ? item.listing.description
      : item.activity.shortDescription || item.activity.description;
  return (
    <div className="group bg-white border border-gray-200 rounded-2xl overflow-hidden hover:shadow-lg transition-all p-5 flex flex-col sm:flex-row gap-5">
      <div className="w-full sm:w-44 h-44 rounded-xl overflow-hidden bg-gray-100 shrink-0">
        <ItemPhoto item={item} sizes="(max-width: 640px) 100vw, 176px" />
      </div>
      <div className="flex-1 min-w-0 flex flex-col justify-between">
        <div>
          <div className="flex items-center justify-between gap-2 mb-1.5">
            <span className="text-[10px] font-bold text-amber-700 uppercase tracking-wider bg-amber-50 px-2 py-0.5 rounded-md border border-amber-200 truncate">
              {item.city || item.area?.name}
            </span>
            <span className="text-[11px] text-gray-400 font-semibold shrink-0">{item.province}</span>
          </div>
          <h3 className="text-base font-bold text-gray-900 leading-snug">{item.title}</h3>
          <p className="text-xs text-gray-600 mt-2 leading-relaxed line-clamp-3">{text}</p>
          <p className="text-[11px] text-gray-500 mt-2">{gemFacts(item)}</p>
        </div>
        <div className="mt-3 pt-3 border-t border-gray-100 flex items-center justify-between gap-3">
          <span className="text-sm font-black text-gray-900">
            {mzn(price.currentPrice)} <span className="text-[10px] text-gray-400 font-medium">{price.unit}</span>
          </span>
          <Link
            to={discoverItemUrl(item)}
            className="px-3 py-1.5 bg-gray-900 hover:bg-gray-800 text-white rounded-lg text-xs font-semibold whitespace-nowrap transition-colors"
          >
            Explore
          </Link>
        </div>
      </div>
    </div>
  );
};

export const FeaturedExperienceCard: React.FC<{ item: Extract<DiscoverItem, { kind: 'experience' }> }> = ({ item }) => {
  const { activity } = item;
  const price = itemPrice(item);
  const operator = activity.type === 'dmc_package' && activity.hostName ? ` · ${activity.hostName}` : '';
  return (
    <div className="bg-white border border-gray-200 rounded-2xl overflow-hidden hover:shadow-lg transition-all flex flex-col group">
      <div className="relative aspect-[16/10] bg-gray-100 overflow-hidden">
        <ItemPhoto item={item} sizes="(max-width: 768px) 100vw, 33vw" />
        <span className="absolute top-3 left-3 px-2.5 py-1 bg-white/90 backdrop-blur-xs text-gray-900 rounded-full text-[10px] font-bold">
          {activity.category || 'Trip'}
        </span>
        <span className="absolute top-3 right-3 max-w-[50%] truncate px-2.5 py-1 bg-[#009A60] text-white rounded-full text-[10px] font-extrabold">
          {item.city}
        </span>
      </div>
      <div className="p-5 flex-1 flex flex-col justify-between">
        <div>
          <h3 className="font-bold text-base text-gray-900 leading-snug">{item.title}</h3>
          <p className="text-[11px] text-emerald-700 font-semibold mt-1">
            {activity.duration}
            {operator}
          </p>
          <p className="text-xs text-gray-600 mt-2 line-clamp-2">
            {activity.shortDescription || activity.description}
          </p>
        </div>
        <div className="mt-4 pt-3 border-t border-gray-100 flex items-center justify-between">
          <div>
            <span className="text-[10px] text-gray-400 block font-semibold">From</span>
            <span className="text-sm font-black text-gray-900">{mzn(price.currentPrice)}</span>
            {price.hasActiveOffer && (
              <span className="ml-1.5 text-[11px] text-gray-400 line-through">{mzn(price.originalPrice)}</span>
            )}
            <span className="block text-[10px] text-gray-400 font-medium">{price.unit}</span>
          </div>
          <Link
            to={discoverItemUrl(item)}
            className="px-4 py-2 bg-[#009A60] hover:bg-[#008250] text-white rounded-xl text-xs font-bold transition-all shadow-xs"
          >
            {activity.type === 'dmc_package' ? 'View Itinerary' : 'Book Experience'}
          </Link>
        </div>
      </div>
    </div>
  );
};

export const DealCard: React.FC<{ deal: DiscoverDeal }> = ({ deal }) => {
  const { item } = deal;
  const deadline = formatDealDeadline(deal.daysRemaining);
  const near = nearLabel(item);
  return (
    <div className="bg-white border border-gray-200 rounded-2xl overflow-hidden hover:shadow-lg transition-all group flex flex-col">
      <div className="relative aspect-square bg-gray-100 overflow-hidden">
        <ItemPhoto item={item} sizes="(max-width: 640px) 100vw, (max-width: 1024px) 50vw, 25vw" />
        <div className="absolute top-3 left-3 px-2.5 py-1 bg-emerald-600 text-white rounded-full text-[10px] font-extrabold flex items-center gap-1 shadow-md">
          <Tag size={12} />
          <span>{deal.discountLabel}</span>
        </div>
        <div className="absolute top-3 right-3 px-2 py-0.5 bg-black/60 backdrop-blur-xs text-white rounded-full text-[9px] font-bold uppercase tracking-wider">
          {item.kind === 'stay' ? 'Stay' : 'Experience'}
        </div>
        {deadline && (
          <div
            className={`absolute bottom-3 left-3 px-2.5 py-1 rounded-full text-[10px] font-extrabold ${
              (deal.daysRemaining ?? 99) <= 7 ? 'bg-amber-400 text-gray-900' : 'bg-white/90 text-gray-800'
            }`}
          >
            {deadline}
          </div>
        )}
      </div>
      <div className="p-4 flex-1 flex flex-col justify-between">
        <div>
          <div className="flex items-center justify-between gap-2 text-xs text-gray-500 mb-1">
            <span className="font-semibold truncate">
              {item.city || 'Mozambique'}
              {near && ` · ${near}`}
            </span>
            {item.rating > 0 && (
              <span className="flex items-center gap-1 font-bold text-gray-900 shrink-0">
                <Star size={13} className="text-amber-500 fill-amber-500" />
                {item.rating.toFixed(1)}
              </span>
            )}
          </div>
          <h4 className="font-bold text-sm text-gray-900 line-clamp-1">{deal.title}</h4>
          {deal.offerName && (
            <p className="text-[11px] text-emerald-700 font-semibold mt-1 line-clamp-1">{deal.offerName}</p>
          )}
        </div>
        <div className="mt-4 pt-3 border-t border-gray-100 flex items-end justify-between gap-2">
          <div>
            <span className="block text-xs text-gray-400 line-through">{mzn(deal.originalPrice)}</span>
            <span className="text-base font-black text-gray-900 whitespace-nowrap">{mzn(deal.currentPrice)}</span>
            <span className="text-[10px] text-gray-400 block font-medium">{priceUnit(item)}</span>
          </div>
          <Link
            to={discoverItemUrl(item)}
            className="px-3.5 py-1.5 bg-[#009A60] hover:bg-[#008250] text-white rounded-xl text-xs font-bold transition-all whitespace-nowrap"
          >
            Book
          </Link>
        </div>
      </div>
    </div>
  );
};
