import {
  PRODUCTION_FIREBASE_DATABASE_ID,
  PRODUCTION_FIREBASE_PROJECT_ID,
  ProductionFirestoreBlockedError,
} from '../../src/config/firebaseEnvironment';

function assertLocalEmulatorHost(envName: string, value: string | undefined): void {
  if (!value || !value.trim()) {
    throw new ProductionFirestoreBlockedError(
      `Emulator integration tests require ${envName} to be set (for example, 127.0.0.1:8080).`,
      'test',
      'isolated-blocked'
    );
  }
  const host = value.trim().replace(/^https?:\/\//i, '').split(':')[0].toLowerCase();
  if (host !== '127.0.0.1' && host !== 'localhost' && host !== '[::1]') {
    throw new ProductionFirestoreBlockedError(
      `Refusing to run emulator tests against non-local host in ${envName}: ${host}.`,
      'test',
      'isolated-blocked'
    );
  }
}

assertLocalEmulatorHost('FIRESTORE_EMULATOR_HOST', process.env.FIRESTORE_EMULATOR_HOST);

if (
  process.env.GCLOUD_PROJECT === PRODUCTION_FIREBASE_PROJECT_ID ||
  process.env.FIREBASE_EMULATOR_PROJECT_ID === PRODUCTION_FIREBASE_PROJECT_ID ||
  process.env.FIREBASE_EMULATOR_DATABASE_ID === PRODUCTION_FIREBASE_DATABASE_ID
) {
  throw new ProductionFirestoreBlockedError(
    'Refusing to run emulator tests using production Firebase project or database IDs.',
    'test',
    'isolated-blocked'
  );
}

process.env.NODE_ENV = 'test';
process.env.VITE_APP_ENV = 'test';
process.env.APP_ENV = 'test';
process.env.VITE_USE_FIREBASE_EMULATORS = 'true';
process.env.FIREBASE_EMULATOR_PROJECT_ID =
  process.env.FIREBASE_EMULATOR_PROJECT_ID || 'demo-mozbookings-test';
