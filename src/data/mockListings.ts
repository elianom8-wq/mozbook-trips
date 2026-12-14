import type { Listing } from '../services/listingService';
import { addDaysToIsoDate, getTodayInMaputoIso } from '../utils/minimumStay';

export const MOCK_LISTINGS: Listing[] = [
  {
    id: 'mock-1',
    status: 'published',
    title: 'Modern Cliffside Oceanfront Villa & Infinity Pool',
    location: 'Praia do Tofo, Inhambane',
    city: 'Tofo',
    province: 'Inhambane',
    residenceType: 'beachfront residence',
    price: 2000,
    minNights: 2,
    maxGuests: 8,
    bedrooms: 3,
    beds: 4,
    bathrooms: 3,
    rating: 4.96,
    images: ['https://images.unsplash.com/photo-1499793983690-e29da59ef1c2?auto=format&fit=crop&w=1200&q=80'],
    dates: 'Available next week',
    hostId: 'mock-host-1',
    isHostVerified: true,
    description: 'Breathtaking ocean views over Tofo bay with private infinity pool, outdoor braai, and direct access to pristine beaches.',
    coordinates: { lat: -23.8567, lng: 35.5458 },
    specialOffer: {
      enabled: true,
      offerType: 'percentage',
      originalPrice: 2000,
      specialPrice: 1600,
      discountPercent: 20,
      offerName: 'Summer Special',
      startDate: addDaysToIsoDate(getTodayInMaputoIso(), -7),
      endDate: addDaysToIsoDate(getTodayInMaputoIso(), 25),
      isSeasonal: true,
      seasonalTag: 'Summer'
    },
    nearbyPlaces: [
      { name: 'Tofo Ocean Snorkel & Whale Shark Safari', category: 'activity', distance: '3 min walk' },
      { name: 'Dino’s Beach Bar & Prawns', category: 'restaurant', distance: '5 min walk' },
    ]
  },
  {
    id: 'mock-2',
    status: 'published',
    title: 'Executive City Residence with Panoramic Bay Views',
    location: 'Polana Cimento, Maputo',
    city: 'Maputo',
    province: 'Maputo Cidade',
    residenceType: 'city residence',
    price: 210,
    minNights: 1,
    maxGuests: 4,
    bedrooms: 2,
    beds: 2,
    bathrooms: 2,
    rating: 4.92,
    images: ['https://images.unsplash.com/photo-1545324418-cc1a3fa10c00?auto=format&fit=crop&w=1200&q=80'],
    dates: 'Available all season',
    hostId: 'mock-host-2',
    isHostVerified: true,
    description: 'High-end urban residence in prime Maputo diplomacy quarter. Fast fiber Wi-Fi, generator backup, and private balcony.',
    coordinates: { lat: -25.9692, lng: 32.5732 },
    nearbyPlaces: [
      { name: 'Dhow Maputo Waterfront & Lounge', category: 'restaurant', distance: '5 min walk' },
      { name: 'Mercado Central de Maputo', category: 'shopping', distance: '12 min walk' },
    ]
  },
  {
    id: 'mock-3',
    status: 'published',
    title: 'Peaceful Family Normal Residence with Lush Garden',
    location: 'Sommerschield II, Maputo',
    city: 'Maputo',
    province: 'Maputo Cidade',
    residenceType: 'normal residence',
    price: 180,
    minNights: 2,
    maxGuests: 6,
    bedrooms: 3,
    beds: 3,
    bathrooms: 2,
    rating: 4.89,
    images: ['https://images.unsplash.com/photo-1580587771525-78b9dba3b914?auto=format&fit=crop&w=1200&q=80'],
    dates: 'Flexible dates available',
    hostId: 'mock-host-3',
    isHostVerified: true,
    description: 'Standalone comfortable 3-bedroom family residence with private swimming pool, electric fence security, and parking.',
    coordinates: { lat: -25.9525, lng: 32.5931 },
    nearbyPlaces: [
      { name: 'Jardim dos Professores', category: 'nature', distance: '6 min walk' },
      { name: 'Zambi Waterfront Seafood', category: 'restaurant', distance: '8 min drive' },
    ]
  },
  {
    id: 'mock-4',
    status: 'published',
    title: 'Chic Designer Studio Apartment in Downtown',
    location: 'Baixa de Maputo, Maputo',
    city: 'Maputo',
    province: 'Maputo Cidade',
    residenceType: 'studio apartment',
    price: 95,
    minNights: 1,
    maxGuests: 2,
    bedrooms: 1,
    beds: 1,
    bathrooms: 1,
    rating: 4.95,
    images: ['https://images.unsplash.com/photo-1522708323590-d24dbb6b0267?auto=format&fit=crop&w=1200&q=80'],
    dates: 'Instant book available',
    hostId: 'mock-host-4',
    isHostVerified: true,
    description: 'Modern open-plan studio flat with fully equipped kitchenette, air conditioning, smart TV, and dedicated workspace.',
    coordinates: { lat: -25.9715, lng: 32.5744 },
    nearbyPlaces: [
      { name: 'Casa de Ferro (Iron House)', category: 'culture', distance: '4 min walk' },
      { name: 'Maputo Railway Station & Gallery', category: 'culture', distance: '6 min walk' },
    ]
  },
  {
    id: 'mock-5',
    status: 'published',
    title: 'Tranquil Country Residence Estate & Citrus Groves',
    location: 'Namaacha, Maputo Province',
    city: 'Namaacha',
    province: 'Maputo Província',
    residenceType: 'country residence',
    price: 160,
    minNights: 2,
    maxGuests: 8,
    bedrooms: 4,
    beds: 5,
    bathrooms: 3,
    rating: 4.94,
    images: ['https://images.unsplash.com/photo-1510798831971-661eb04b3739?auto=format&fit=crop&w=1200&q=80'],
    dates: 'Nov 1 – Mar 30',
    hostId: 'mock-host-5',
    isHostVerified: false,
    description: 'Spacious rural homestead surrounded by fresh mountain breezes, fruit orchards, and hiking trails in the Lebombo range.',
    coordinates: { lat: -25.9754, lng: 32.0298 },
    nearbyPlaces: [
      { name: 'Namaacha Cascades & Waterfalls', category: 'nature', distance: '10 min drive' },
      { name: 'Santuário de Nossa Senhora de Fátima', category: 'culture', distance: '5 min drive' },
    ]
  },
  {
    id: 'mock-6',
    status: 'published',
    title: 'Wild Safari Chalet & Bushveld Eco-Lodge',
    location: 'Gorongosa National Park, Sofala',
    city: 'Gorongosa',
    province: 'Sofala',
    residenceType: 'lodge',
    price: 340,
    minNights: 3,
    maxGuests: 4,
    bedrooms: 2,
    beds: 2,
    bathrooms: 2,
    rating: 4.98,
    images: ['https://images.unsplash.com/photo-1542718610-a1d656d1884c?auto=format&fit=crop&w=1200&q=80'],
    dates: 'Available next month',
    hostId: 'mock-host-6',
    isHostVerified: true,
    description: 'Exclusive eco-lodge nestled near Lake Urema. Guided morning game drives, solar power backup, and authentic safari hospitality.',
    coordinates: { lat: -18.7622, lng: 34.3644 },
    nearbyPlaces: [
      { name: 'Gorongosa Lion & Elephant Safari', category: 'activity', distance: '1 min walk' },
      { name: 'Mount Gorongosa Rainforest Trail', category: 'nature', distance: '25 min drive' },
    ]
  }
];

export const SHOWCASE_LISTING_IDS: readonly string[] = MOCK_LISTINGS
  .map((listing) => listing.id)
  .filter((id): id is string => Boolean(id));

const SHOWCASE_LISTING_ID_SET = new Set<string>(SHOWCASE_LISTING_IDS);

export function isShowcaseListingId(listingId?: string | null): boolean {
  if (!listingId || typeof listingId !== 'string') return false;
  return SHOWCASE_LISTING_ID_SET.has(listingId.trim());
}

