import {
  collection,
  getDocs,
  getDoc,
  doc,
  query,
  where,
  orderBy
} from 'firebase/firestore';
import { db, auth } from '../firebase';
import { TransportOffering } from '../types/transport';
import { sanitizeFirestorePayload } from './listingService';
import {
  stripInternalFinancialFields,
  TRANSPORT_SERVICE_FEE_BASES,
  validateHostFeeInput,
  validatePartnerServiceFeeBasis,
} from '../utils/listingFees';
import { getTodayInMaputoIso, isStrictlyIsoDate } from '../utils/minimumStay';
import { validatePromotionDraft } from '../utils/pricingEngine';

const COLLECTION = 'activities_trips';
const STORAGE_KEY_TRANSPORT = 'mozbook_transport_services';

function getLocalTransports(): TransportOffering[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY_TRANSPORT);
    return raw ? JSON.parse(raw) : [];
  } catch {
    return [];
  }
}

function saveLocalTransports(items: TransportOffering[]) {
  try {
    localStorage.setItem(STORAGE_KEY_TRANSPORT, JSON.stringify(items));
  } catch (err) {
    console.warn('LocalStorage save failed for transport:', err);
  }
}

function stripJsonTimestamps<T extends Record<string, any>>(obj: T): T {
  const clean: Record<string, any> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (value === undefined) continue;
    if (value && typeof value === 'object' && ('_methodName' in value || typeof (value as any).isEqual === 'function')) {
      continue;
    }
    clean[key] = value;
  }
  return clean as T;
}

/**
 * Creates a new Transport service for the authenticated partner via POST /api/activities.
 * Stored in existing 'activities_trips' collection with type: 'transport'.
 */
export async function createTransportService(
  transportData: Omit<TransportOffering, 'id' | 'createdAt' | 'updatedAt'>
): Promise<TransportOffering> {
  const currentUser = auth.currentUser;
  if (!currentUser || typeof (currentUser as any).getIdToken !== 'function') {
    throw new Error('Authentication required: You must be logged in to create a transport service.');
  }

  const idToken = await currentUser.getIdToken();
  if (!idToken) {
    throw new Error('Authentication required: Missing valid session token.');
  }

  const targetStatus = transportData.status || 'published';
  const basePrice = Number(
    (transportData as any).pricePerBooking ?? transportData.price ?? (transportData as any).priceAdult ?? 0
  );
  if (targetStatus !== 'draft' && (!Number.isFinite(basePrice) || basePrice <= 0)) {
    throw new Error('Transport rate must be greater than zero.');
  }

  if (Object.prototype.hasOwnProperty.call(transportData, 'partnerServiceFee')) {
    const feeCheck = validateHostFeeInput((transportData as any).partnerServiceFee, 'Partner Service Fee');
    if (feeCheck.ok === false) {
      throw new Error(feeCheck.error);
    }
  }

  if (Object.prototype.hasOwnProperty.call(transportData, 'partnerServiceFeeBasis')) {
    const basisCheck = validatePartnerServiceFeeBasis(
      (transportData as any).partnerServiceFeeBasis,
      TRANSPORT_SERVICE_FEE_BASES
    );
    if (basisCheck.ok === false) {
      throw new Error(basisCheck.error);
    }
  }

  if ((transportData as any).specialOffer?.enabled) {
    const promoCheck = validatePromotionDraft({
      regularPrice: basePrice,
      offer: (transportData as any).specialOffer,
    });
    if (!promoCheck.valid) {
      throw new Error(promoCheck.error || 'Invalid special offer configuration.');
    }
  }

  if (Array.isArray((transportData as any).specificDates) && targetStatus !== 'draft') {
    const todayMaputo = getTodayInMaputoIso();
    for (const d of (transportData as any).specificDates) {
      if (!isStrictlyIsoDate(d) || d < todayMaputo) {
        throw new Error(`Operating date (${d}) must be today or a future date in Africa/Maputo.`);
      }
    }
  }

  const requestBody = sanitizeFirestorePayload(
    stripJsonTimestamps(
      stripInternalFinancialFields({
        ...transportData,
        hostId: currentUser.uid,
        status: targetStatus,
        type: 'transport',
        currency: 'MZN',
      })
    )
  );

  const res = await fetch('/api/activities', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${idToken}`,
    },
    body: JSON.stringify(requestBody),
  });

  const resJson = await res.json().catch(() => ({}));
  if (!res.ok || !resJson?.success) {
    throw new Error(resJson?.error || `Failed to create transport service (HTTP ${res.status}).`);
  }

  const savedActivity = resJson.activity || {};
  const newOffering: TransportOffering = {
    ...transportData,
    ...savedActivity,
    id: resJson.id || savedActivity.id,
    hostId: savedActivity.hostId || currentUser.uid,
    type: 'transport',
    currency: 'MZN',
    status: savedActivity.status || targetStatus,
    createdAt: savedActivity.createdAt || new Date().toISOString(),
    updatedAt: savedActivity.updatedAt || new Date().toISOString(),
  };

  const local = getLocalTransports();
  saveLocalTransports([newOffering, ...local.filter(t => t.id !== newOffering.id)]);

  return newOffering;
}

/**
 * Updates an existing Transport service via PATCH /api/activities/:id.
 */
export async function updateTransportService(
  id: string,
  updates: Partial<TransportOffering>
): Promise<boolean> {
  if (!id) {
    throw new Error('Transport service ID is required for updates.');
  }
  if (id.startsWith('tr_')) {
    throw new Error('Cannot update unsynced local transport.');
  }

  const currentUser = auth.currentUser;
  if (!currentUser || typeof (currentUser as any).getIdToken !== 'function') {
    throw new Error('Authentication required: You must be logged in to update a transport service.');
  }

  const idToken = await currentUser.getIdToken();
  if (!idToken) {
    throw new Error('Authentication required: Missing valid session token.');
  }

  if (Object.prototype.hasOwnProperty.call(updates, 'partnerServiceFee')) {
    const feeCheck = validateHostFeeInput((updates as any).partnerServiceFee, 'Partner Service Fee');
    if (feeCheck.ok === false) {
      throw new Error(feeCheck.error);
    }
  }

  if (Object.prototype.hasOwnProperty.call(updates, 'partnerServiceFeeBasis')) {
    const basisCheck = validatePartnerServiceFeeBasis(
      (updates as any).partnerServiceFeeBasis,
      TRANSPORT_SERVICE_FEE_BASES
    );
    if (basisCheck.ok === false) {
      throw new Error(basisCheck.error);
    }
  }

  const hasPriceUpdate =
    (updates as any).pricePerBooking !== undefined ||
    updates.price !== undefined ||
    (updates as any).priceAdult !== undefined;
  const nextBasePrice = Number(
    (updates as any).pricePerBooking ?? updates.price ?? (updates as any).priceAdult
  );
  if (hasPriceUpdate && (!Number.isFinite(nextBasePrice) || nextBasePrice <= 0)) {
    throw new Error('Transport rate must be greater than zero.');
  }

  if ((updates as any).specialOffer?.enabled && hasPriceUpdate) {
    const promoCheck = validatePromotionDraft({
      regularPrice: nextBasePrice,
      offer: (updates as any).specialOffer,
    });
    if (!promoCheck.valid) {
      throw new Error(promoCheck.error || 'Invalid special offer configuration.');
    }
  }

  const sanitizedUpdates = sanitizeFirestorePayload(
    stripJsonTimestamps(
      stripInternalFinancialFields({
        ...updates,
        type: 'transport',
      })
    )
  );

  const res = await fetch(`/api/activities/${id}`, {
    method: 'PATCH',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${idToken}`,
    },
    body: JSON.stringify(sanitizedUpdates),
  });

  const resJson = await res.json().catch(() => ({}));
  if (!res.ok || !resJson?.success) {
    throw new Error(resJson?.error || `Failed to update transport service (HTTP ${res.status}).`);
  }

  const now = new Date().toISOString();
  const local = getLocalTransports();
  const idx = local.findIndex(t => t.id === id);
  if (idx >= 0) {
    local[idx] = { ...local[idx], ...(resJson.activity || updates), updatedAt: now };
    saveLocalTransports(local);
  }

  return true;
}

/**
 * Retrieves a single Transport service by its document ID.
 */
export async function getTransportServiceById(id: string): Promise<TransportOffering | null> {
  try {
    const docRef = doc(db, COLLECTION, id);
    const snap = await getDoc(docRef);
    if (snap.exists() && snap.data().type === 'transport') {
      return { id: snap.id, ...snap.data() } as TransportOffering;
    }
  } catch (err) {
    console.warn('Firestore getDoc transport failed:', err);
  }

  const local = getLocalTransports();
  return local.find(t => t.id === id) || null;
}

/**
 * Retrieves all Transport services owned by a specific Partner (hostId).
 */
export async function getHostTransportServices(hostId: string): Promise<TransportOffering[]> {
  if (!hostId) return [];

  try {
    const coll = collection(db, COLLECTION);
    const q = query(
      coll,
      where('hostId', '==', hostId),
      where('type', '==', 'transport')
    );
    const snap = await getDocs(q);
    if (!snap.empty) {
      const items: TransportOffering[] = [];
      snap.forEach(d => {
        items.push({ id: d.id, ...d.data() } as TransportOffering);
      });
      return items;
    }
  } catch (err) {
    console.warn('Firestore getHostTransportServices failed, using local cache:', err);
  }

  const local = getLocalTransports();
  return local.filter(t => t.hostId === hostId);
}

/**
 * Deletes a Transport service via authoritative DELETE /api/activities/:id endpoint.
 */
export async function deleteTransportService(id: string): Promise<boolean> {
  if (!id) return false;

  if (!id.startsWith('tr_')) {
    const currentUser = auth.currentUser;
    if (!currentUser || typeof (currentUser as any).getIdToken !== 'function') {
      throw new Error('Authentication required: You must be logged in to delete a transport service.');
    }
    const idToken = await currentUser.getIdToken();
    if (!idToken) {
      throw new Error('Authentication required: Missing valid session token.');
    }

    const res = await fetch(`/api/activities/${id}`, {
      method: 'DELETE',
      headers: {
        Authorization: `Bearer ${idToken}`,
      },
    });
    const resJson = await res.json().catch(() => ({}));
    if (!res.ok || !resJson?.success) {
      throw new Error(resJson?.error || `Failed to delete transport service (HTTP ${res.status}).`);
    }
  }

  const local = getLocalTransports();
  saveLocalTransports(local.filter(t => t.id !== id));
  return true;
}
