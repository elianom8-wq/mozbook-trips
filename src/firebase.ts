import { initializeApp } from 'firebase/app';
import { connectAuthEmulator, getAuth } from 'firebase/auth';
import { connectFirestoreEmulator, getFirestore } from 'firebase/firestore';
import { connectStorageEmulator, getStorage } from 'firebase/storage';
import { resolveFirebaseEnvironment } from './config/firebaseEnvironment';

export const firebaseEnvironment = resolveFirebaseEnvironment();

if (firebaseEnvironment.mode === 'isolated-blocked') {
  console.warn(
    `[Firebase Isolation] ${firebaseEnvironment.reason} (env=${firebaseEnvironment.environment}, target=${firebaseEnvironment.firebaseConfig.projectId}/${firebaseEnvironment.firebaseConfig.firestoreDatabaseId})`
  );
}

const app = initializeApp(firebaseEnvironment.firebaseConfig);
export const db = getFirestore(app, firebaseEnvironment.firebaseConfig.firestoreDatabaseId);
export const auth = getAuth(app);
export const storage = getStorage(app);

let emulatorsConnected = false;
if (firebaseEnvironment.usingEmulator && !emulatorsConnected) {
  emulatorsConnected = true;
  if (firebaseEnvironment.firestoreEmulator) {
    connectFirestoreEmulator(
      db,
      firebaseEnvironment.firestoreEmulator.host,
      firebaseEnvironment.firestoreEmulator.port
    );
  }
  if (firebaseEnvironment.authEmulatorUrl) {
    connectAuthEmulator(auth, firebaseEnvironment.authEmulatorUrl, { disableWarnings: true });
  }
  if (firebaseEnvironment.storageEmulator) {
    connectStorageEmulator(
      storage,
      firebaseEnvironment.storageEmulator.host,
      firebaseEnvironment.storageEmulator.port
    );
  }
}

// Fast-fail upload retry timeout (10s instead of default 10min) to prevent indefinite hanging
storage.maxUploadRetryTime = 10000;
storage.maxOperationRetryTime = 10000;

export default app;
