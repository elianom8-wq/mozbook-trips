import productionConfig from '../../firebase-applet-config.json';

export type AppEnvironment = 'production' | 'preview' | 'development' | 'test';
export type FirebaseConnectionMode = 'production' | 'staging' | 'emulator' | 'isolated-blocked';

export interface FirebaseClientConfig {
  projectId: string;
  appId: string;
  apiKey: string;
  authDomain: string;
  firestoreDatabaseId: string;
  storageBucket: string;
  messagingSenderId: string;
  measurementId?: string;
  oAuthClientId?: string;
  recaptchaSiteKey?: string;
}

export interface EmulatorEndpoint {
  host: string;
  port: number;
}

export interface FirebaseEnvironmentResolution {
  environment: AppEnvironment;
  mode: FirebaseConnectionMode;
  firebaseConfig: FirebaseClientConfig;
  isProductionTarget: boolean;
  isIsolated: boolean;
  usingEmulator: boolean;
  firestoreEmulator: EmulatorEndpoint | null;
  authEmulatorUrl: string | null;
  storageEmulator: EmulatorEndpoint | null;
  explicitProductionOptIn?: boolean;
  reason: string;
}

export interface ResolveFirebaseEnvironmentInput {
  envVars?: Record<string, string | undefined>;
  viteMode?: string;
  isViteProd?: boolean;
  hostname?: string;
  allowExplicitProdInNonProd?: boolean;
}

export const PRODUCTION_FIREBASE_PROJECT_ID = productionConfig.projectId;
export const PRODUCTION_FIREBASE_DATABASE_ID = productionConfig.firestoreDatabaseId;
export const PRODUCTION_CLOUD_RUN_SERVICE = 'mozbookings';
export const PRODUCTION_CLOUD_RUN_REGION = 'europe-west1';

export class ProductionFirestoreBlockedError extends Error {
  public readonly environment: AppEnvironment;
  public readonly mode: FirebaseConnectionMode;

  constructor(message: string, environment: AppEnvironment, mode: FirebaseConnectionMode) {
    super(message);
    this.name = 'ProductionFirestoreBlockedError';
    this.environment = environment;
    this.mode = mode;
  }
}

function readRuntimeEnvVars(): Record<string, string | undefined> {
  const merged: Record<string, string | undefined> = {};

  if (typeof process !== 'undefined' && process.env) {
    for (const [k, v] of Object.entries(process.env)) {
      if (v !== undefined) merged[k] = v;
    }
  }

  try {
    const metaEnv = (import.meta as unknown as { env?: Record<string, unknown> })?.env;
    if (metaEnv && typeof metaEnv === 'object') {
      for (const [k, v] of Object.entries(metaEnv)) {
        if (typeof v === 'string') merged[k] = v;
        else if (typeof v === 'boolean') merged[k] = v ? 'true' : 'false';
      }
    }
  } catch {
    // import.meta.env unavailable in this runtime
  }

  return merged;
}

function readViteMode(): { mode?: string; isProd?: boolean } {
  try {
    const metaEnv = (import.meta as unknown as { env?: { MODE?: string; PROD?: boolean } })?.env;
    if (metaEnv) {
      return {
        mode: typeof metaEnv.MODE === 'string' ? metaEnv.MODE : undefined,
        isProd: typeof metaEnv.PROD === 'boolean' ? metaEnv.PROD : undefined,
      };
    }
  } catch {
    // ignore
  }
  return {};
}

function readBrowserHostname(): string | undefined {
  if (typeof window !== 'undefined' && window.location && typeof window.location.hostname === 'string') {
    return window.location.hostname;
  }
  return undefined;
}

function extractHostnameFromUrl(rawUrl?: string): string | undefined {
  if (!rawUrl || typeof rawUrl !== 'string') return undefined;
  try {
    return new URL(rawUrl).hostname;
  } catch {
    return undefined;
  }
}

export function isPreviewHostname(hostname?: string): boolean {
  if (!hostname) return false;
  return /^ais-(dev|pre)-/i.test(hostname.trim());
}

export function isLocalHostname(hostname?: string): boolean {
  if (!hostname) return false;
  const h = hostname.trim().toLowerCase();
  return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]';
}

export function isProductionFirebaseTarget(projectId?: string, databaseId?: string): boolean {
  if (!projectId) return false;
  const sameProject = projectId.trim() === PRODUCTION_FIREBASE_PROJECT_ID;
  const sameDb = !databaseId || databaseId.trim() === PRODUCTION_FIREBASE_DATABASE_ID;
  return sameProject && sameDb;
}

/**
 * Verifies genuine Cloud Run production identity (`mozbookings` in `europe-west1`)
 * using server-injected runtime metadata rather than relying on APP_URL alone.
 */
export function isVerifiedProductionCloudRun(
  envVars: Record<string, string | undefined>,
  browserHostname?: string
): boolean {
  if (isPreviewHostname(browserHostname)) return false;

  const service = envVars.K_SERVICE?.trim();
  if (service !== PRODUCTION_CLOUD_RUN_SERVICE) return false;

  const explicitEnv = normalizeExplicitAppEnv(envVars.VITE_APP_ENV || envVars.APP_ENV);
  if (explicitEnv && explicitEnv !== 'production') return false;

  const region = (
    envVars.CLOUD_RUN_REGION ||
    envVars.K_REGION ||
    envVars.GOOGLE_CLOUD_REGION ||
    ''
  )
    .trim()
    .toLowerCase();
  if (region && region !== PRODUCTION_CLOUD_RUN_REGION) return false;

  const gcpProject = (envVars.GOOGLE_CLOUD_PROJECT || envVars.GCLOUD_PROJECT || '').trim();
  if (gcpProject && gcpProject !== PRODUCTION_FIREBASE_PROJECT_ID) return false;

  return true;
}

export function parseEmulatorHostPort(
  rawHostPort: string | undefined,
  defaultPort: number
): EmulatorEndpoint | null {
  if (!rawHostPort || typeof rawHostPort !== 'string') return null;
  const cleaned = rawHostPort.trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '');
  if (!cleaned) return null;
  const lastColon = cleaned.lastIndexOf(':');
  if (lastColon === -1) {
    return { host: cleaned, port: defaultPort };
  }
  const host = cleaned.slice(0, lastColon).replace(/^\[|\]$/g, '');
  const portNum = Number(cleaned.slice(lastColon + 1));
  if (!host || !Number.isInteger(portNum) || portNum <= 0 || portNum > 65535) {
    return null;
  }
  return { host, port: portNum };
}

export function buildIsolatedFirebaseConfig(env: AppEnvironment): FirebaseClientConfig {
  const safeSuffix = env === 'production' ? 'isolated' : env;
  const projectId = `demo-mozbookings-${safeSuffix}`;
  return {
    projectId,
    appId: `1:000000000000:web:isolated-${safeSuffix}`,
    apiKey: `demo-isolated-${safeSuffix}-key`,
    authDomain: `${projectId}.firebaseapp.com`,
    firestoreDatabaseId: `${safeSuffix}-isolated`,
    storageBucket: `${projectId}.firebasestorage.app`,
    messagingSenderId: '000000000000',
    measurementId: '',
    oAuthClientId: '',
    recaptchaSiteKey: '',
  };
}

function normalizeExplicitAppEnv(raw?: string): AppEnvironment | null {
  if (!raw) return null;
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'production' || normalized === 'prod') return 'production';
  if (normalized === 'preview' || normalized === 'staging') return 'preview';
  if (normalized === 'development' || normalized === 'dev' || normalized === 'local') return 'development';
  if (normalized === 'test' || normalized === 'testing') return 'test';
  return null;
}

export function resolveFirebaseEnvironment(
  input: ResolveFirebaseEnvironmentInput = {}
): FirebaseEnvironmentResolution {
  const usingExplicitEnvVars = input.envVars !== undefined;
  const envVars = input.envVars ?? readRuntimeEnvVars();
  const viteMeta = usingExplicitEnvVars ? {} : readViteMode();
  const viteMode = input.viteMode ?? viteMeta.mode;
  const isViteProd = input.isViteProd ?? viteMeta.isProd;
  const browserHostname = input.hostname ?? readBrowserHostname() ?? undefined;
  const appUrlHostname = extractHostnameFromUrl(envVars.APP_URL) ?? undefined;
  const hostname = browserHostname ?? appUrlHostname;

  // 1. Determine canonical AppEnvironment
  // Precedence: test > browser preview host > verified production Cloud Run > preview APP_URL > explicit override > local > prod > dev
  let environment: AppEnvironment;
  const explicitAppEnv = normalizeExplicitAppEnv(envVars.VITE_APP_ENV || envVars.APP_ENV);
  const isTestRuntime =
    envVars.VITEST === 'true' ||
    envVars.NODE_ENV === 'test' ||
    (viteMode && viteMode.toLowerCase() === 'test') ||
    explicitAppEnv === 'test';
  const verifiedProdCloudRun =
    !isTestRuntime && isVerifiedProductionCloudRun(envVars, browserHostname);

  if (isTestRuntime) {
    environment = 'test';
  } else if (isPreviewHostname(browserHostname)) {
    // AI Studio browser preview/dev hosts MUST always resolve to preview.
    environment = 'preview';
  } else if (verifiedProdCloudRun) {
    // Genuine Cloud Run `mozbookings` (europe-west1) resolves to production even if APP_URL still references an old ais-pre-* hostname.
    environment = 'production';
  } else if (isPreviewHostname(appUrlHostname)) {
    // Ordinary preview/AI Studio containers (without verified Cloud Run production identity) stay isolated even if NODE_ENV/APP_ENV=production.
    environment = 'preview';
  } else if (explicitAppEnv) {
    environment = explicitAppEnv;
  } else if (isLocalHostname(hostname)) {
    environment = 'development';
  } else if (viteMode && viteMode.toLowerCase() === 'preview') {
    environment = 'preview';
  } else if (envVars.NODE_ENV === 'production' || isViteProd === true) {
    environment = 'production';
  } else {
    environment = 'development';
  }

  // 2. Check emulator configuration
  const useEmulatorsFlag =
    envVars.VITE_USE_FIREBASE_EMULATORS === 'true' ||
    envVars.USE_FIREBASE_EMULATORS === 'true';
  const rawFirestoreEmulator =
    envVars.FIRESTORE_EMULATOR_HOST || envVars.VITE_FIRESTORE_EMULATOR_HOST;
  const rawAuthEmulator =
    envVars.FIREBASE_AUTH_EMULATOR_HOST || envVars.VITE_AUTH_EMULATOR_HOST;
  const rawStorageEmulator =
    envVars.FIREBASE_STORAGE_EMULATOR_HOST || envVars.VITE_STORAGE_EMULATOR_HOST;

  const firestoreEmulator = parseEmulatorHostPort(rawFirestoreEmulator, 8080)
    ?? (useEmulatorsFlag ? { host: '127.0.0.1', port: 8080 } : null);
  const authEmulatorParsed = parseEmulatorHostPort(rawAuthEmulator, 9099)
    ?? (useEmulatorsFlag ? { host: '127.0.0.1', port: 9099 } : null);
  const storageEmulator = parseEmulatorHostPort(rawStorageEmulator, 9199)
    ?? (useEmulatorsFlag ? { host: '127.0.0.1', port: 9199 } : null);
  const authEmulatorUrl = authEmulatorParsed
    ? `http://${authEmulatorParsed.host}:${authEmulatorParsed.port}`
    : null;

  const emulatorRequested = Boolean(rawFirestoreEmulator || useEmulatorsFlag);

  // 3. Test mode: emulator ONLY or strict isolation (NEVER production)
  if (environment === 'test') {
    if (emulatorRequested && firestoreEmulator) {
      const emulatorProjectId =
        envVars.FIREBASE_EMULATOR_PROJECT_ID ||
        envVars.VITE_FIREBASE_PROJECT_ID ||
        'demo-mozbookings-test';
      const safeProjectId =
        emulatorProjectId === PRODUCTION_FIREBASE_PROJECT_ID
          ? 'demo-mozbookings-test'
          : emulatorProjectId;
      const emulatorDbId =
        envVars.FIREBASE_EMULATOR_DATABASE_ID || '(default)';

      return {
        environment,
        mode: 'emulator',
        firebaseConfig: {
          ...buildIsolatedFirebaseConfig('test'),
          projectId: safeProjectId,
          firestoreDatabaseId: emulatorDbId,
          authDomain: `${safeProjectId}.firebaseapp.com`,
          storageBucket: `${safeProjectId}.firebasestorage.app`,
        },
        isProductionTarget: false,
        isIsolated: true,
        usingEmulator: true,
        firestoreEmulator,
        authEmulatorUrl,
        storageEmulator,
        reason: 'Test environment bound to local Firebase Emulator.',
      };
    }

    return {
      environment,
      mode: 'isolated-blocked',
      firebaseConfig: buildIsolatedFirebaseConfig('test'),
      isProductionTarget: false,
      isIsolated: true,
      usingEmulator: false,
      firestoreEmulator: null,
      authEmulatorUrl: null,
      storageEmulator: null,
      reason: 'Test environment isolated from production Firestore (default mocks active).',
    };
  }

  // 4. Explicit emulator mode in development / preview
  if (emulatorRequested && firestoreEmulator && environment !== 'production') {
    const rawEmulatorProject =
      envVars.VITE_FIREBASE_PROJECT_ID ||
      envVars.FIREBASE_EMULATOR_PROJECT_ID ||
      `demo-mozbookings-${environment}`;
    const safeProjectId =
      rawEmulatorProject === PRODUCTION_FIREBASE_PROJECT_ID
        ? `demo-mozbookings-${environment}`
        : rawEmulatorProject;

    return {
      environment,
      mode: 'emulator',
      firebaseConfig: {
        ...buildIsolatedFirebaseConfig(environment),
        projectId: safeProjectId,
        firestoreDatabaseId: envVars.VITE_FIREBASE_DATABASE_ID || '(default)',
        authDomain: `${safeProjectId}.firebaseapp.com`,
        storageBucket: `${safeProjectId}.firebasestorage.app`,
      },
      isProductionTarget: false,
      isIsolated: true,
      usingEmulator: true,
      firestoreEmulator,
      authEmulatorUrl,
      storageEmulator,
      reason: `${environment} environment bound to local Firebase Emulator.`,
    };
  }

  // 5. Dedicated non-production staging Firebase project override
  // Reject reusing the production Firebase projectId (even with a different databaseId) unless explicitly reviewed & opted in.
  const stagingProjectId = (
    envVars.VITE_FIREBASE_PROJECT_ID ||
    envVars.FIREBASE_STAGING_PROJECT_ID ||
    ''
  ).trim();
  const stagingDbId = (
    envVars.VITE_FIREBASE_DATABASE_ID ||
    envVars.FIREBASE_STAGING_DATABASE_ID ||
    ''
  ).trim();
  const allowSharedProdProjectInStaging =
    envVars.VITE_ALLOW_STAGING_SHARED_PRODUCTION_PROJECT === 'true' ||
    envVars.ALLOW_STAGING_SHARED_PRODUCTION_PROJECT === 'true';
  const stagingProjectAllowed =
    Boolean(stagingProjectId) &&
    (stagingProjectId !== PRODUCTION_FIREBASE_PROJECT_ID ||
      (allowSharedProdProjectInStaging &&
        Boolean(stagingDbId) &&
        stagingDbId !== PRODUCTION_FIREBASE_DATABASE_ID));

  if (environment !== 'production' && stagingProjectAllowed) {
    return {
      environment,
      mode: 'staging',
      firebaseConfig: {
        projectId: stagingProjectId,
        appId: envVars.VITE_FIREBASE_APP_ID || `1:000000000000:web:${environment}`,
        apiKey: envVars.VITE_FIREBASE_API_KEY || `staging-${environment}-key`,
        authDomain: envVars.VITE_FIREBASE_AUTH_DOMAIN || `${stagingProjectId}.firebaseapp.com`,
        firestoreDatabaseId: stagingDbId || '(default)',
        storageBucket: envVars.VITE_FIREBASE_STORAGE_BUCKET || `${stagingProjectId}.firebasestorage.app`,
        messagingSenderId: envVars.VITE_FIREBASE_MESSAGING_SENDER_ID || '000000000000',
        measurementId: envVars.VITE_FIREBASE_MEASUREMENT_ID || '',
        oAuthClientId: envVars.VITE_FIREBASE_OAUTH_CLIENT_ID || '',
        recaptchaSiteKey: envVars.VITE_FIREBASE_RECAPTCHA_SITE_KEY || '',
      },
      isProductionTarget: false,
      isIsolated: true,
      usingEmulator: false,
      firestoreEmulator: null,
      authEmulatorUrl: null,
      storageEmulator: null,
      reason: `${environment} environment configured with dedicated non-production Firebase project.`,
    };
  }

  // 6. Production environment (Cloud Run europe-west1 / production Firebase Hosting / custom domain)
  if (environment === 'production') {
    return {
      environment: 'production',
      mode: 'production',
      firebaseConfig: { ...productionConfig },
      isProductionTarget: true,
      isIsolated: false,
      usingEmulator: false,
      firestoreEmulator: null,
      authEmulatorUrl: null,
      storageEmulator: null,
      reason: 'Verified production environment using production Firebase configuration.',
    };
  }

  // 7. Explicit opt-in ONLY for non-production environments (never silent fallback)
  const allowExplicitProd =
    input.allowExplicitProdInNonProd ??
    (envVars.VITE_ALLOW_PRODUCTION_FIREBASE === 'true' ||
      envVars.ALLOW_PRODUCTION_FIREBASE === 'true');

  if (allowExplicitProd) {
    return {
      environment,
      mode: 'production',
      firebaseConfig: { ...productionConfig },
      isProductionTarget: true,
      isIsolated: false,
      usingEmulator: false,
      firestoreEmulator: null,
      authEmulatorUrl: null,
      storageEmulator: null,
      explicitProductionOptIn: true,
      reason: `${environment} explicitly opted into production Firebase via ALLOW_PRODUCTION_FIREBASE=true.`,
    };
  }

  // 8. Default fail-safe: block silent fallback to production Firestore in preview and development
  return {
    environment,
    mode: 'isolated-blocked',
    firebaseConfig: buildIsolatedFirebaseConfig(environment),
    isProductionTarget: false,
    isIsolated: true,
    usingEmulator: false,
    firestoreEmulator: null,
    authEmulatorUrl: null,
    storageEmulator: null,
    reason: `${environment} environment is isolated from production Firestore. Configure emulators or a non-production staging project to enable live database access.`,
  };
}

/**
 * Resolves a Firestore REST API document URL strictly respecting environment isolation.
 * Returns `null` when running in isolated-blocked or non-emulator test modes so no
 * HTTP request can silently reach production Firestore.
 */
export function getFirestoreRestDocumentUrl(
  collectionPath: string,
  documentId: string,
  resolution: FirebaseEnvironmentResolution = resolveFirebaseEnvironment()
): string | null {
  if (resolution.mode === 'isolated-blocked') {
    return null;
  }
  if (resolution.environment === 'test' && !resolution.usingEmulator) {
    return null;
  }
  if (resolution.usingEmulator && resolution.firestoreEmulator) {
    const { host, port } = resolution.firestoreEmulator;
    return `http://${host}:${port}/v1/projects/${resolution.firebaseConfig.projectId}/databases/${resolution.firebaseConfig.firestoreDatabaseId}/documents/${collectionPath}/${documentId}`;
  }
  return `https://firestore.googleapis.com/v1/projects/${resolution.firebaseConfig.projectId}/databases/${resolution.firebaseConfig.firestoreDatabaseId}/documents/${collectionPath}/${documentId}`;
}

/**
 * Guards server-side Firestore initialization against accidental production access
 * from test, preview, or development runtimes.
 */
export function assertServerFirestoreTargetAllowed(
  resolution: FirebaseEnvironmentResolution
): void {
  const targetsProductionProject =
    resolution.firebaseConfig.projectId.trim() === PRODUCTION_FIREBASE_PROJECT_ID;

  if (resolution.environment === 'test' && !resolution.usingEmulator && targetsProductionProject) {
    throw new ProductionFirestoreBlockedError(
      'Automated tests are blocked from accessing production Firestore. Use mocks or the Firestore Emulator.',
      resolution.environment,
      resolution.mode
    );
  }

  if (
    (resolution.environment === 'preview' || resolution.environment === 'development') &&
    !resolution.usingEmulator &&
    !resolution.explicitProductionOptIn &&
    targetsProductionProject
  ) {
    throw new ProductionFirestoreBlockedError(
      `${resolution.environment} environment is blocked from silently accessing production Firestore.`,
      resolution.environment,
      resolution.mode
    );
  }
}
