import { vi } from 'vitest';
import {
  buildIsolatedFirebaseConfig,
  PRODUCTION_FIREBASE_DATABASE_ID,
  PRODUCTION_FIREBASE_PROJECT_ID,
  ProductionFirestoreBlockedError,
} from '../../src/config/firebaseEnvironment';

const testConfig = buildIsolatedFirebaseConfig('test');

const mockApp = {
  name: '[DEFAULT]',
  options: { ...testConfig },
};

const mockDb = {
  type: 'firestore',
  app: mockApp,
  _databaseId: {
    projectId: testConfig.projectId,
    database: testConfig.firestoreDatabaseId,
  },
};

const mockAuth = {
  app: mockApp,
  currentUser: null,
  onAuthStateChanged: vi.fn((cb: (user: unknown) => void) => {
    cb(null);
    return () => {};
  }),
  signOut: vi.fn(async () => {}),
};

const mockStorage = {
  app: mockApp,
  maxUploadRetryTime: 10000,
  maxOperationRetryTime: 10000,
};

const testFirebaseEnvironment = {
  environment: 'test' as const,
  mode: 'isolated-blocked' as const,
  firebaseConfig: testConfig,
  isProductionTarget: false,
  isIsolated: true,
  usingEmulator: false,
  firestoreEmulator: null,
  authEmulatorUrl: null,
  storageEmulator: null,
  reason: 'Test environment isolated from production Firestore (default Vitest mocks active).',
};

vi.mock('../../src/firebase', () => ({
  default: mockApp,
  db: mockDb,
  auth: mockAuth,
  storage: mockStorage,
  firebaseEnvironment: testFirebaseEnvironment,
}));

const emptySnapshot = {
  empty: true,
  size: 0,
  docs: [] as unknown[],
  forEach: (_cb: (doc: unknown) => void) => {},
};

const emptyDocSnap = (id = '') => ({
  id,
  exists: () => false,
  data: () => undefined,
});

const makeRef = (...segments: unknown[]) => ({
  __mockRef: true,
  path: segments
    .filter((s) => typeof s === 'string')
    .join('/'),
  id:
    typeof segments[segments.length - 1] === 'string'
      ? (segments[segments.length - 1] as string)
      : 'mock_doc_id',
});

vi.mock('firebase/firestore', () => {
  const MockTimestamp = {
    now: () => ({ seconds: Math.floor(Date.now() / 1000), nanoseconds: 0, toDate: () => new Date() }),
    fromDate: (d: Date) => ({
      seconds: Math.floor(d.getTime() / 1000),
      nanoseconds: 0,
      toDate: () => d,
    }),
    fromMillis: (ms: number) => ({
      seconds: Math.floor(ms / 1000),
      nanoseconds: (ms % 1000) * 1_000_000,
      toDate: () => new Date(ms),
    }),
  };

  return {
    getFirestore: vi.fn(() => mockDb),
    initializeFirestore: vi.fn(() => mockDb),
    connectFirestoreEmulator: vi.fn(),
    collection: vi.fn((...args: unknown[]) => makeRef(...args)),
    collectionGroup: vi.fn((_db: unknown, name: string) => makeRef(name)),
    doc: vi.fn((...args: unknown[]) => makeRef(...args)),
    query: vi.fn((ref: unknown, ...constraints: unknown[]) => ({ __mockQuery: true, ref, constraints })),
    where: vi.fn((field: string, op: string, value: unknown) => ({ field, op, value })),
    orderBy: vi.fn((field: string, direction?: string) => ({ field, direction: direction || 'asc' })),
    limit: vi.fn((n: number) => ({ limit: n })),
    limitToLast: vi.fn((n: number) => ({ limitToLast: n })),
    startAfter: vi.fn((...values: unknown[]) => ({ startAfter: values })),
    startAt: vi.fn((...values: unknown[]) => ({ startAt: values })),
    endBefore: vi.fn((...values: unknown[]) => ({ endBefore: values })),
    endAt: vi.fn((...values: unknown[]) => ({ endAt: values })),
    documentId: vi.fn(() => '__name__'),
    getDoc: vi.fn(async (ref?: { id?: string }) => emptyDocSnap(ref?.id)),
    getDocFromServer: vi.fn(async (ref?: { id?: string }) => emptyDocSnap(ref?.id)),
    getDocs: vi.fn(async () => emptySnapshot),
    getDocsFromServer: vi.fn(async () => emptySnapshot),
    setDoc: vi.fn(async () => {}),
    addDoc: vi.fn(async (_ref: unknown, _data: unknown) => makeRef('mock_added_id')),
    updateDoc: vi.fn(async () => {}),
    deleteDoc: vi.fn(async () => {}),
    onSnapshot: vi.fn((_target: unknown, onNext?: (snap: unknown) => void) => {
      if (typeof onNext === 'function') {
        onNext(emptySnapshot);
      }
      return () => {};
    }),
    serverTimestamp: vi.fn(() => ({ _methodName: 'serverTimestamp' })),
    increment: vi.fn((n: number) => ({ _methodName: 'increment', operand: n })),
    arrayUnion: vi.fn((...items: unknown[]) => ({ _methodName: 'arrayUnion', items })),
    arrayRemove: vi.fn((...items: unknown[]) => ({ _methodName: 'arrayRemove', items })),
    deleteField: vi.fn(() => ({ _methodName: 'deleteField' })),
    writeBatch: vi.fn(() => ({
      set: vi.fn(),
      update: vi.fn(),
      delete: vi.fn(),
      commit: vi.fn(async () => {}),
    })),
    runTransaction: vi.fn(async (_db: unknown, updateFunction: (tx: unknown) => Promise<unknown>) =>
      updateFunction({
        get: vi.fn(async (ref?: { id?: string }) => emptyDocSnap(ref?.id)),
        set: vi.fn(),
        update: vi.fn(),
        delete: vi.fn(),
      })
    ),
    getCountFromServer: vi.fn(async () => ({ data: () => ({ count: 0 }) })),
    getAggregateFromServer: vi.fn(async () => ({ data: () => ({}) })),
    Timestamp: MockTimestamp,
    FieldValue: {
      serverTimestamp: () => ({ _methodName: 'serverTimestamp' }),
      increment: (n: number) => ({ _methodName: 'increment', operand: n }),
    },
  };
});

vi.mock('firebase/auth', () => ({
  getAuth: vi.fn(() => mockAuth),
  connectAuthEmulator: vi.fn(),
  onAuthStateChanged: vi.fn((_auth: unknown, cb: (user: unknown) => void) => {
    cb(null);
    return () => {};
  }),
  signInWithPopup: vi.fn(async () => {
    throw new Error('Mocked Firebase Auth: signInWithPopup disabled in automated unit tests.');
  }),
  signOut: vi.fn(async () => {}),
  GoogleAuthProvider: vi.fn(() => ({})),
}));

vi.mock('firebase/storage', () => ({
  getStorage: vi.fn(() => mockStorage),
  connectStorageEmulator: vi.fn(),
  ref: vi.fn((_storage: unknown, path?: string) => ({ fullPath: path || '', name: path || '' })),
  uploadBytes: vi.fn(async () => ({ ref: { fullPath: '' } })),
  uploadBytesResumable: vi.fn(() => ({
    on: vi.fn(),
    snapshot: { ref: { fullPath: '' }, bytesTransferred: 0, totalBytes: 0 },
  })),
  getDownloadURL: vi.fn(async () => 'https://example.invalid/mock-storage-url'),
  deleteObject: vi.fn(async () => {}),
}));

// Hard network guard: fail immediately if any test attempts to contact live production Firebase endpoints.
const BLOCKED_FIREBASE_HOST_PATTERN =
  /(^|\.)(firestore\.googleapis\.com|identitytoolkit\.googleapis\.com|securetoken\.googleapis\.com|firebasestorage\.googleapis\.com)$/i;

const originalFetch = globalThis.fetch;
if (typeof originalFetch === 'function') {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const rawUrl =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;

    try {
      const parsed = new URL(rawUrl);
      const isFirebaseHost = BLOCKED_FIREBASE_HOST_PATTERN.test(parsed.hostname);
      const referencesProd =
        rawUrl.includes(PRODUCTION_FIREBASE_PROJECT_ID) ||
        rawUrl.includes(PRODUCTION_FIREBASE_DATABASE_ID);

      if (isFirebaseHost || referencesProd) {
        throw new ProductionFirestoreBlockedError(
          `Blocked network request to live Firebase endpoint during automated tests: ${parsed.hostname}${parsed.pathname}`,
          'test',
          'isolated-blocked'
        );
      }
    } catch (err) {
      if (err instanceof ProductionFirestoreBlockedError) {
        throw err;
      }
      // Relative or non-URL input: allow through to normal test behavior
    }

    return originalFetch(input, init);
  }) as typeof fetch;
}
