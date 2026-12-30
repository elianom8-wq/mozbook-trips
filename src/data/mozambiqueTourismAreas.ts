/**
 * Known travel areas in Mozambique.
 *
 * Partners type towns in many ways ("Tofo", "Praia do Tofo", "Barra"), and activities store
 * only a town, never a province. This table groups those spellings into one destination and
 * supplies the province and a map position. It holds no inventory, prices, photos or ratings.
 *
 * Order matters: specific places come before the cities whose names they may contain.
 */
export interface TourismArea {
  id: string;
  name: string;
  /** Must match a MOZAMBIQUE_PROVINCES id used by the Discover filter. */
  province: string;
  coords: { lat: number; lng: number };
  /** Lowercase, without accents. */
  aliases: string[];
  tag?: string;
  description?: string;
  /** Popular with travellers. Hidden Gems looks for lesser-known offers inside these. */
  popular: boolean;
}

export const TOURISM_AREAS: TourismArea[] = [
  {
    id: 'ponta-do-ouro',
    name: 'Ponta do Ouro & Malongane',
    province: 'Maputo Province',
    coords: { lat: -26.8436, lng: 32.8872 },
    aliases: ['ponta do ouro', 'malongane', 'ponta mamoli', 'maputo special reserve', 'maputo national park'],
    tag: 'Dolphin Reserve',
    description: 'Dolphin encounters, beach launches, coastal dune forest and a relaxed seaside feel.',
    popular: true,
  },
  {
    id: 'inhaca',
    name: 'Inhaca Island',
    province: 'Maputo City',
    coords: { lat: -26.0117, lng: 32.9300 },
    aliases: ['inhaca'],
    tag: 'Island Escape',
    description: 'Sandbanks, reefs and lighthouse walks across the bay from Maputo.',
    popular: true,
  },
  {
    id: 'namaacha',
    name: 'Namaacha',
    province: 'Maputo Province',
    coords: { lat: -25.9754, lng: 32.0298 },
    aliases: ['namaacha'],
    tag: 'Lebombo Mountains',
    description: 'Cool highland air, waterfalls and orchards near the Eswatini border.',
    popular: true,
  },
  {
    id: 'bilene',
    name: 'Praia do Bilene',
    province: 'Gaza',
    coords: { lat: -25.2652, lng: 33.2458 },
    aliases: ['bilene'],
    tag: 'Lagoon Beach',
    description: 'A wide, calm lagoon with white sand, popular for family weekends.',
    popular: true,
  },
  {
    id: 'xai-xai',
    name: 'Xai-Xai & Chidenguele',
    province: 'Gaza',
    coords: { lat: -25.0519, lng: 33.6442 },
    aliases: ['xai-xai', 'xai xai', 'chidenguele', 'chongoene'],
    tag: 'Coast & Lakes',
    description: 'Long Indian Ocean beaches and freshwater lakes behind the dunes.',
    popular: true,
  },
  {
    id: 'tofo',
    name: 'Praia do Tofo & Barra',
    province: 'Inhambane',
    coords: { lat: -23.8567, lng: 35.5458 },
    aliases: ['tofo', 'tofinho', 'praia da barra', 'barra'],
    tag: 'Marine Megafauna',
    description: 'Known for whale sharks, manta rays, surf breaks and fresh seafood on the beach.',
    popular: true,
  },
  {
    id: 'vilankulo',
    name: 'Vilankulo & Bazaruto Archipelago',
    province: 'Inhambane',
    coords: { lat: -22.0167, lng: 35.3167 },
    aliases: ['vilankulo', 'vilanculos', 'vilankulos', 'bazaruto', 'benguerra', 'magaruque', 'inhassoro'],
    tag: 'National Marine Park',
    description: 'Turquoise sandbars, dugong habitat and dhow trips between coral islands.',
    popular: true,
  },
  {
    id: 'gorongosa',
    name: 'Gorongosa National Park',
    province: 'Sofala',
    coords: { lat: -18.7622, lng: 34.3644 },
    aliases: ['gorongosa', 'chitengo'],
    tag: 'Wildlife Safari',
    description: 'A celebrated conservation recovery, with lions, elephants and fever tree forest.',
    popular: true,
  },
  {
    id: 'chimanimani',
    name: 'Chimanimani & Chimoio',
    province: 'Manica',
    coords: { lat: -19.1164, lng: 33.4833 },
    aliases: ['chimanimani', 'chimoio', 'chicamba', 'mount binga'],
    tag: 'Highland Hiking',
    description: 'Mountain trails, granite domes and forest around the country’s highest peak.',
    popular: true,
  },
  {
    id: 'cahora-bassa',
    name: 'Cahora Bassa & Songo',
    province: 'Tete',
    coords: { lat: -15.6100, lng: 32.7700 },
    aliases: ['cahora bassa', 'songo'],
    tag: 'Lake & Fishing',
    description: 'One of Africa’s largest reservoirs, known for tiger fishing and houseboats.',
    popular: true,
  },
  {
    id: 'gurue',
    name: 'Gurué & Mount Namúli',
    province: 'Zambézia',
    coords: { lat: -15.4636, lng: 36.9800 },
    aliases: ['gurue', 'namuli'],
    tag: 'Tea Highlands',
    description: 'Rolling tea plantations, cool mist and hiking below Mount Namúli.',
    popular: true,
  },
  {
    id: 'zalala',
    name: 'Praia de Zalala & Quelimane',
    province: 'Zambézia',
    coords: { lat: -17.8786, lng: 36.8883 },
    aliases: ['zalala', 'quelimane'],
    tag: 'Coconut Coast',
    description: 'A long, uncrowded beach backed by coconut palms.',
    popular: true,
  },
  {
    id: 'ilha-de-mocambique',
    name: 'Ilha de Moçambique',
    province: 'Nampula',
    coords: { lat: -15.0342, lng: 40.7358 },
    aliases: ['ilha de mocambique', 'mozambique island', 'island of mozambique', 'chocas', 'mossuril'],
    tag: 'UNESCO World Heritage',
    description: 'Centuries of Swahili, Portuguese and Indian Ocean history in coral stone.',
    popular: true,
  },
  {
    id: 'nacala',
    name: 'Nacala',
    province: 'Nampula',
    coords: { lat: -14.5428, lng: 40.6728 },
    aliases: ['nacala', 'fernao veloso'],
    tag: 'Deep Bay Diving',
    description: 'A deep natural bay with calm diving and quiet beaches.',
    popular: true,
  },
  {
    id: 'pemba',
    name: 'Pemba & Quirimbas Archipelago',
    province: 'Cabo Delgado',
    coords: { lat: -12.9732, lng: 40.5178 },
    aliases: ['pemba', 'quirimbas', 'ibo', 'wimbe', 'murrebue'],
    tag: 'Coral Islands',
    description: 'A vast natural bay and a chain of coral islands to the north.',
    popular: true,
  },
  {
    id: 'lake-niassa',
    name: 'Lake Niassa & Lichinga',
    province: 'Niassa',
    coords: { lat: -13.3128, lng: 35.2406 },
    aliases: ['lake niassa', 'lago niassa', 'meponda', 'metangula', 'lichinga', 'niassa special reserve'],
    tag: 'Freshwater Coast',
    description: 'Clear lake water, colourful cichlid fish and mountain backdrops.',
    popular: true,
  },
  // Larger towns last, so "Inhambane, Tofo & Barra" resolves to Tofo.
  {
    id: 'inhambane',
    name: 'Inhambane City',
    province: 'Inhambane',
    coords: { lat: -23.8650, lng: 35.3833 },
    aliases: ['inhambane', 'maxixe'],
    tag: 'Historic Bay Town',
    description: 'A quiet old port town and the gateway to the beaches of Tofo and Barra.',
    popular: true,
  },
  {
    id: 'beira',
    name: 'Beira',
    province: 'Sofala',
    coords: { lat: -19.8316, lng: 34.8370 },
    aliases: ['beira'],
    popular: false,
  },
  {
    id: 'nampula',
    name: 'Nampula City',
    province: 'Nampula',
    coords: { lat: -15.1165, lng: 39.2666 },
    aliases: ['nampula'],
    popular: false,
  },
  {
    id: 'tete',
    name: 'Tete City',
    province: 'Tete',
    coords: { lat: -16.1564, lng: 33.5867 },
    aliases: ['tete'],
    popular: false,
  },
  {
    id: 'matola',
    name: 'Matola',
    province: 'Maputo Province',
    coords: { lat: -25.9622, lng: 32.4589 },
    aliases: ['matola'],
    popular: false,
  },
  {
    id: 'maputo',
    name: 'Maputo & Costa do Sol',
    province: 'Maputo City',
    coords: { lat: -25.9692, lng: 32.5732 },
    aliases: ['maputo', 'costa do sol', 'polana', 'catembe', 'katembe'],
    tag: 'Art, Food & Nightlife',
    description: 'Baixa markets, jacaranda avenues, live music and peri-peri prawns.',
    popular: true,
  },
];
