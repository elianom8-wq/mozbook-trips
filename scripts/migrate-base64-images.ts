import { getApp, getApps, initializeApp } from 'firebase-admin/app';
import { FieldValue, getFirestore } from 'firebase-admin/firestore';
import { getStorage } from 'firebase-admin/storage';
import fs from 'fs';
import path from 'path';
import {
  FileCheckpointStore,
  FirebaseAdminStorageUploader,
  ImageBackupEntry,
  MigratableCollection,
  runBase64ImageMigration,
} from '../src/server/imageMigrationService';

function parseCliArgs(argv: string[]) {
  let dryRun = true;
  let batchSize = 5;
  let checkpointFile = path.resolve(process.cwd(), 'migration-checkpoint.json');
  // Identity documents are private and handled separately: pass --collections=verifications to include them.
  let collections: MigratableCollection[] = ['listings', 'activities_trips'];
  // Finished records are recognised by their content, so a re-run is safe without the checkpoint.
  let resume = false;
  let backupDir = path.resolve(process.cwd(), `image-backup-${new Date().toISOString().replace(/[:.]/g, '-')}`);
  let restoreDir = '';

  for (const arg of argv) {
    if (arg === '--execute' || arg === '--dry-run=false') {
      dryRun = false;
    } else if (arg === '--dry-run' || arg === '--dry-run=true') {
      dryRun = true;
    } else if (arg === '--resume') {
      resume = true;
    } else if (arg.startsWith('--backup-dir=')) {
      backupDir = path.resolve(process.cwd(), arg.split('=')[1]);
    } else if (arg.startsWith('--restore=')) {
      restoreDir = path.resolve(process.cwd(), arg.split('=')[1]);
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

  return { dryRun, batchSize, checkpointFile, collections, resume, backupDir, restoreDir };
}

const mb = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(2)} MB`;

async function restore(adminDb: any, dir: string) {
  for (const name of fs.readdirSync(dir).filter((f) => f.endsWith('.json'))) {
    const { collection, docId, fields } = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')) as ImageBackupEntry;
    await adminDb.collection(collection).doc(docId).update(
      Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, v === null ? FieldValue.delete() : v]))
    );
    console.log(`Restored ${collection}/${docId}`);
  }
}

export function connect() {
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
  return { adminDb, bucket, storageBucket };
}

async function main() {
  const args = parseCliArgs(process.argv.slice(2));
  const { adminDb, bucket, storageBucket } = connect();

  if (args.restoreDir) {
    await restore(adminDb, args.restoreDir);
    return;
  }

  const [bucketExists] = await bucket.exists();
  if (!bucketExists) {
    throw new Error(
      `Photo storage "${storageBucket}" does not exist. In the Firebase console open Storage, choose "Get started", then run this again.`
    );
  }

  const checkpointStore = new FileCheckpointStore(args.checkpointFile);
  const storageUploader = args.dryRun ? undefined : new FirebaseAdminStorageUploader(bucket);

  console.log(args.dryRun ? 'Trial run: nothing will be changed.' : `Moving photos. Originals are saved in ${args.backupDir}`);

  const summary = await runBase64ImageMigration({
    adminDb,
    storageUploader,
    checkpointStore,
    dryRun: args.dryRun,
    batchSize: args.batchSize,
    collections: args.collections,
    resumeFromCheckpoint: args.resume,
    // Copies of a listing are converted too: skipping one would leave an oversized record behind.
    skipDuplicateHostTitles: false,
    backup: async (entry) => {
      fs.mkdirSync(args.backupDir, { recursive: true });
      fs.writeFileSync(path.join(args.backupDir, `${entry.collection}__${entry.docId}.json`), JSON.stringify(entry));
    },
  });

  for (const r of summary.records) {
    console.log(`${r.status.padEnd(24)} ${r.collection}/${r.docId}  ${mb(r.beforeBytes)} -> ${mb(r.afterBytes)}  photos: ${r.uniqueImagesDecoded}${r.reason ? `  ${r.reason}` : ''}`);
  }
  console.log(`\nRecords: ${mb(summary.totalBeforeBytes)} -> ${mb(summary.totalAfterBytes)}. Photo storage used: ${mb(summary.totalStorageBytesProjected)}. Failed: ${summary.failedDocs}.`);
  if (args.dryRun) console.log('To make the change, run: npm run photos:move');
  if (summary.failedDocs > 0) process.exitCode = 1;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(err?.message || err);
    process.exit(1);
  });
}
