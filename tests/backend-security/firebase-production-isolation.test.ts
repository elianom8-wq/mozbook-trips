import { describe, it, expect, vi } from 'vitest';
import * as firebaseEnv from '../../src/config/firebaseEnvironment';
import {
  PRODUCTION_FIREBASE_DATABASE_ID,
  PRODUCTION_FIREBASE_PROJECT_ID,
  ProductionFirestoreBlockedError,
  assertServerFirestoreTargetAllowed,
  getFirestoreRestDocumentUrl,
  isLocalHostname,
  isPreviewHostname,
  isProductionFirebaseTarget,
  resolveFirebaseEnvironment,
} from '../../src/config/firebaseEnvironment';
import { db, firebaseEnvironment } from '../../src/firebase';
import { resolveAdminContext } from '../../src/server/adminAuth';
import * as paymentService from '../../src/server/paymentService';

describe('Stage 1 — Firestore Production Isolation', () => {
  it('isolates automated test runs from production Firebase by default', () => {
    expect(firebaseEnvironment.environment).toBe('test');
    expect(firebaseEnvironment.mode).toBe('isolated-blocked');
    expect(firebaseEnvironment.isProductionTarget).toBe(false);
    expect(firebaseEnvironment.isIsolated).toBe(true);
    expect(firebaseEnvironment.firebaseConfig.projectId).not.toBe(PRODUCTION_FIREBASE_PROJECT_ID);
    expect(firebaseEnvironment.firebaseConfig.firestoreDatabaseId).not.toBe(
      PRODUCTION_FIREBASE_DATABASE_ID
    );
    expect((db as any).app?.options?.projectId).not.toBe(PRODUCTION_FIREBASE_PROJECT_ID);
  });

  it('always isolates AI Studio preview hostnames even when NODE_ENV=production', () => {
    for (const host of [
      'ais-dev-yndx2tyrfrmr7fjpucr3wb-285674361792.europe-west2.run.app',
      'ais-pre-yndx2tyrfrmr7fjpucr3wb-285674361792.europe-west2.run.app',
    ]) {
      expect(isPreviewHostname(host)).toBe(true);
      const res = resolveFirebaseEnvironment({
        envVars: { NODE_ENV: 'production' },
        isViteProd: true,
        viteMode: 'production',
        hostname: host,
      });
      expect(res.environment).toBe('preview');
      expect(res.mode).toBe('isolated-blocked');
      expect(res.isProductionTarget).toBe(false);
      expect(res.isIsolated).toBe(true);
      expect(res.firebaseConfig.projectId).toBe('demo-mozbookings-preview');
      expect(getFirestoreRestDocumentUrl('listings', 'abc', res)).toBeNull();
    }
  });

  it('isolates AI Studio preview via server APP_URL when hostname is absent', () => {
    const res = resolveFirebaseEnvironment({
      envVars: {
        NODE_ENV: 'production',
        APP_URL: 'https://ais-pre-yndx2tyrfrmr7fjpucr3wb-285674361792.europe-west2.run.app',
      },
    });
    expect(res.environment).toBe('preview');
    expect(res.mode).toBe('isolated-blocked');
    expect(res.isProductionTarget).toBe(false);
  });

  it('isolates local development without silently falling back to production', () => {
    expect(isLocalHostname('localhost')).toBe(true);
    expect(isLocalHostname('127.0.0.1')).toBe(true);

    const res = resolveFirebaseEnvironment({
      envVars: { NODE_ENV: 'development' },
      hostname: 'localhost',
    });
    expect(res.environment).toBe('development');
    expect(res.mode).toBe('isolated-blocked');
    expect(res.isProductionTarget).toBe(false);
    expect(res.firebaseConfig.projectId).toBe('demo-mozbookings-development');
    expect(getFirestoreRestDocumentUrl('users', 'u1', res)).toBeNull();
  });

  it('resolves production Firebase exclusively for genuine production environments', () => {
    for (const host of [
      'mozbookings.com',
      'mozbookings-xyz123.europe-west1.run.app',
      'hip-graph-485101-k7.web.app',
    ]) {
      const res = resolveFirebaseEnvironment({
        envVars: { NODE_ENV: 'production' },
        isViteProd: true,
        viteMode: 'production',
        hostname: host,
      });
      expect(res.environment).toBe('production');
      expect(res.mode).toBe('production');
      expect(res.isProductionTarget).toBe(true);
      expect(res.isIsolated).toBe(false);
      expect(res.firebaseConfig.projectId).toBe(PRODUCTION_FIREBASE_PROJECT_ID);
      expect(res.firebaseConfig.firestoreDatabaseId).toBe(PRODUCTION_FIREBASE_DATABASE_ID);
      expect(getFirestoreRestDocumentUrl('listings', 'prop1', res)).toBe(
        `https://firestore.googleapis.com/v1/projects/${PRODUCTION_FIREBASE_PROJECT_ID}/databases/${PRODUCTION_FIREBASE_DATABASE_ID}/documents/listings/prop1`
      );
    }
  });

  it('routes test mode to local emulator only when FIRESTORE_EMULATOR_HOST is explicitly set', () => {
    const res = resolveFirebaseEnvironment({
      envVars: {
        VITEST: 'true',
        FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080',
        FIREBASE_AUTH_EMULATOR_HOST: '127.0.0.1:9099',
      },
    });
    expect(res.environment).toBe('test');
    expect(res.mode).toBe('emulator');
    expect(res.usingEmulator).toBe(true);
    expect(res.isProductionTarget).toBe(false);
    expect(res.firestoreEmulator).toEqual({ host: '127.0.0.1', port: 8080 });
    expect(res.authEmulatorUrl).toBe('http://127.0.0.1:9099');
    expect(res.firebaseConfig.projectId).toBe('demo-mozbookings-test');
    expect(getFirestoreRestDocumentUrl('listings', 'test1', res)).toBe(
      'http://127.0.0.1:8080/v1/projects/demo-mozbookings-test/databases/(default)/documents/listings/test1'
    );
  });

  it('never accepts the production projectId + databaseId pair as a staging override', () => {
    expect(
      isProductionFirebaseTarget(PRODUCTION_FIREBASE_PROJECT_ID, PRODUCTION_FIREBASE_DATABASE_ID)
    ).toBe(true);

    const res = resolveFirebaseEnvironment({
      envVars: {
        NODE_ENV: 'development',
        VITE_FIREBASE_PROJECT_ID: PRODUCTION_FIREBASE_PROJECT_ID,
        VITE_FIREBASE_DATABASE_ID: PRODUCTION_FIREBASE_DATABASE_ID,
      },
      hostname: 'localhost',
    });
    expect(res.mode).toBe('isolated-blocked');
    expect(res.isProductionTarget).toBe(false);
  });

  it('accepts a distinct non-production staging Firebase project override in preview', () => {
    const res = resolveFirebaseEnvironment({
      envVars: {
        VITE_FIREBASE_PROJECT_ID: 'mozbookings-staging',
        VITE_FIREBASE_DATABASE_ID: 'staging-db',
      },
      hostname: 'ais-dev-example.europe-west2.run.app',
    });
    expect(res.environment).toBe('preview');
    expect(res.mode).toBe('staging');
    expect(res.isProductionTarget).toBe(false);
    expect(res.firebaseConfig.projectId).toBe('mozbookings-staging');
    expect(res.firebaseConfig.firestoreDatabaseId).toBe('staging-db');
  });

  it('blocks server target assertion when test mode is given production config without emulator', () => {
    expect(() =>
      assertServerFirestoreTargetAllowed({
        environment: 'test',
        mode: 'production',
        firebaseConfig: {
          projectId: PRODUCTION_FIREBASE_PROJECT_ID,
          firestoreDatabaseId: PRODUCTION_FIREBASE_DATABASE_ID,
          appId: 'test',
          apiKey: 'test',
          authDomain: 'test',
          storageBucket: 'test',
          messagingSenderId: 'test',
        },
        isProductionTarget: true,
        isIsolated: false,
        usingEmulator: false,
        firestoreEmulator: null,
        authEmulatorUrl: null,
        storageEmulator: null,
        reason: 'simulated misconfig',
      })
    ).toThrow(ProductionFirestoreBlockedError);
  });

  it('hard-blocks direct fetch calls to production Firestore endpoints during Vitest runs', async () => {
    await expect(
      fetch(
        `https://firestore.googleapis.com/v1/projects/${PRODUCTION_FIREBASE_PROJECT_ID}/databases/${PRODUCTION_FIREBASE_DATABASE_ID}/documents/listings/any`
      )
    ).rejects.toThrow(ProductionFirestoreBlockedError);
  });

  it('resolves genuine Cloud Run mozbookings (europe-west1) to production even without NODE_ENV', async () => {
    const res = resolveFirebaseEnvironment({
      envVars: {
        K_SERVICE: 'mozbookings',
        CLOUD_RUN_REGION: 'europe-west1',
        GOOGLE_CLOUD_PROJECT: PRODUCTION_FIREBASE_PROJECT_ID,
      },
    });
    expect(res.environment).toBe('production');
    expect(res.mode).toBe('production');
    expect(res.isProductionTarget).toBe(true);
    expect(res.firebaseConfig.projectId).toBe(PRODUCTION_FIREBASE_PROJECT_ID);
    expect(res.firebaseConfig.firestoreDatabaseId).toBe(PRODUCTION_FIREBASE_DATABASE_ID);
  });

  it('resolves verified Cloud Run mozbookings (europe-west1) to production even when APP_URL still holds an ais-pre-* hostname', () => {
    const res = resolveFirebaseEnvironment({
      envVars: {
        K_SERVICE: 'mozbookings',
        CLOUD_RUN_REGION: 'europe-west1',
        GOOGLE_CLOUD_PROJECT: PRODUCTION_FIREBASE_PROJECT_ID,
        NODE_ENV: 'production',
        APP_URL: 'https://ais-pre-yndx2tyrfrmr7fjpucr3wb-285674361792.europe-west2.run.app',
      },
    });
    expect(res.environment).toBe('production');
    expect(res.mode).toBe('production');
    expect(res.isProductionTarget).toBe(true);
    expect(res.firebaseConfig.projectId).toBe(PRODUCTION_FIREBASE_PROJECT_ID);
    expect(res.firebaseConfig.firestoreDatabaseId).toBe(PRODUCTION_FIREBASE_DATABASE_ID);
  });

  it('keeps ordinary preview containers isolated even if NODE_ENV=production and APP_ENV=production are set', () => {
    const res = resolveFirebaseEnvironment({
      envVars: {
        NODE_ENV: 'production',
        APP_ENV: 'production',
        APP_URL: 'https://ais-pre-yndx2tyrfrmr7fjpucr3wb-285674361792.europe-west2.run.app',
      },
    });
    expect(res.environment).toBe('preview');
    expect(res.mode).toBe('isolated-blocked');
    expect(res.isProductionTarget).toBe(false);
    expect(getFirestoreRestDocumentUrl('payments', 'pay_1', res)).toBeNull();
  });

  it('does not treat Cloud Run europe-west2 services as verified production Cloud Run', () => {
    const res = resolveFirebaseEnvironment({
      envVars: {
        K_SERVICE: 'mozbookings',
        CLOUD_RUN_REGION: 'europe-west2',
        APP_URL: 'https://ais-pre-yndx2tyrfrmr7fjpucr3wb-285674361792.europe-west2.run.app',
      },
    });
    expect(res.environment).toBe('preview');
    expect(res.mode).toBe('isolated-blocked');
    expect(res.isProductionTarget).toBe(false);
  });

  it('rejects staging overrides that reuse the production Firebase project ID even with a different database ID', () => {
    const res = resolveFirebaseEnvironment({
      envVars: {
        NODE_ENV: 'development',
        VITE_FIREBASE_PROJECT_ID: PRODUCTION_FIREBASE_PROJECT_ID,
        VITE_FIREBASE_DATABASE_ID: 'staging-separate-db',
      },
      hostname: 'localhost',
    });
    expect(res.mode).toBe('isolated-blocked');
    expect(res.isProductionTarget).toBe(false);
    expect(res.firebaseConfig.projectId).not.toBe(PRODUCTION_FIREBASE_PROJECT_ID);
  });

  it('blocks assertServerFirestoreTargetAllowed for preview and development without explicit opt-in', () => {
    for (const env of ['preview', 'development'] as const) {
      expect(() =>
        assertServerFirestoreTargetAllowed({
          environment: env,
          mode: 'production',
          firebaseConfig: {
            projectId: PRODUCTION_FIREBASE_PROJECT_ID,
            firestoreDatabaseId: PRODUCTION_FIREBASE_DATABASE_ID,
            appId: 'test',
            apiKey: 'test',
            authDomain: 'test',
            storageBucket: 'test',
            messagingSenderId: 'test',
          },
          isProductionTarget: true,
          isIsolated: false,
          usingEmulator: false,
          firestoreEmulator: null,
          authEmulatorUrl: null,
          storageEmulator: null,
          explicitProductionOptIn: false,
          reason: 'simulated silent fallback',
        })
      ).toThrow(ProductionFirestoreBlockedError);
    }
  });

  it('returns null from resolveAdminContext in preview isolated-blocked mode without calling Admin SDK', async () => {
    const envSpy = vi.spyOn(firebaseEnv, 'resolveFirebaseEnvironment').mockReturnValue({
      environment: 'preview',
      mode: 'isolated-blocked',
      firebaseConfig: firebaseEnv.buildIsolatedFirebaseConfig('preview'),
      isProductionTarget: false,
      isIsolated: true,
      usingEmulator: false,
      firestoreEmulator: null,
      authEmulatorUrl: null,
      storageEmulator: null,
      reason: 'preview isolated',
    });
    const adminDbSpy = vi.spyOn(paymentService, 'getPrivilegedFirestore');

    try {
      const result = await resolveAdminContext({
        uid: 'sub_admin_preview',
        email: 'sub@mozbook.mz',
        emailVerified: true,
        idToken: 'fake_token',
      });
      expect(result).toBeNull();
      expect(adminDbSpy).not.toHaveBeenCalled();
    } finally {
      adminDbSpy.mockRestore();
      envSpy.mockRestore();
    }
  });
});
