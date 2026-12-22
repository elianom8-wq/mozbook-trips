import { getApp, getApps, initializeApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { getStorage } from 'firebase-admin/storage';
import path from 'path';
import {
  FileCheckpointStore,
  FirebaseAdminStorageUploader,
  MigratableCollection,
  runBase64ImageMigration,
} from '../src/server/imageMigrationService';

function parseCliArgs(argv: string[]) {
  let dryRun = true;
  let batchSize = 5;
  let checkpointFile = path.resolve(process.cwd(), 'migration-checkpoint.json');
  let collections: MigratableCollection[] = ['listings', 'activities_trips', 'verifications'];
  let resume = true;

  for (const arg of argv) {
    if (arg === '--execute' || arg === '--dry-run=false') {
      dryRun = false;
    } else if (arg === '--dry-run' || arg === '--dry-run=true') {
      dryRun = true;
    } else if (arg === '--no-resume') {
      resume = false;
    } else if (arg.startsWith('--batch-size=')) {
      const val = Number(arg.split('=')[1]);
      if (Number.isFinite(val) && val > 0) batchSize = val;
    } else if (arg.startsWith('--checkpoint-file=')) {
      checkpointFile = path.resolve(process.cwd(), arg.split('=')[1]);
    } else if (arg.startsWith('--collections=')) {
      const list = arg
        .split('=')[1]
        .split(',')
        .map((s) => s.trim())
        .filter((s): s is MigratableCollection =>
          s === 'listings' || s === 'activities_trips' || s === 'verifications'
        );
      if (list.length > 0) collections = list;
    }
  }

  return { dryRun, batchSize, checkpointFile, collections, resume };
}

async function main() {
  const args = parseCliArgs(process.argv.slice(2));
  const projectId = process.env.FIREBASE_PROJECT_ID || 'hip-graph-485101-k7';
  const databaseId =
    process.env.FIRESTORE_DATABASE_ID || 'ai-studio-24a2af21-5bd3-4b75-a8bd-e734255b894e';
  const storageBucket =
    process.env.FIREBASE_STORAGE_BUCKET || `${projectId}.firebasestorage.app`;

  const adminApp =
    getApps().length === 0
      ? initializeApp({
          projectId,
          storageBucket,
        })
      : getApp();

  const adminDb = getFirestore(adminApp, databaseId);
  const bucket = getStorage(adminApp).bucket(storageBucket);
  const checkpointStore = new FileCheckpointStore(args.checkpointFile);
  const storageUploader = args.dryRun ? undefined : new FirebaseAdminStorageUploader(bucket);

  console.log('[image-migration] Starting migration run:', {
    dryRun: args.dryRun,
    batchSize: args.batchSize,
    collections: args.collections,
    checkpointFile: args.checkpointFile,
    resumeFromCheckpoint: args.resume,
  });

  const summary = await runBase64ImageMigration({
    adminDb,
    storageUploader,
    checkpointStore,
    dryRun: args.dryRun,
    batchSize: args.batchSize,
    collections: args.collections,
    resumeFromCheckpoint: args.resume,
  });

  console.log('[image-migration] Summary:', JSON.stringify(summary, null, 2));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error('[image-migration] Fatal error:', err);
    process.exit(1);
  });
}
