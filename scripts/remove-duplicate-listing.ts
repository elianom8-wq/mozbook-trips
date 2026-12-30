import fs from 'fs';
import path from 'path';
import { removeDuplicateListing } from '../src/server/imageMigrationService';
import { connect } from './migrate-base64-images';

/** Usage: tsx scripts/remove-duplicate-listing.ts --remove=<id> --keep=<id> [--execute] */
async function main() {
  const option = (name: string) => process.argv.find((a) => a.startsWith(`--${name}=`))?.split('=')[1] || '';
  const [removeId, keepId] = [option('remove'), option('keep')];
  const dryRun = !process.argv.includes('--execute');
  if (!removeId || !keepId) throw new Error('Give both listings: --remove=<id> --keep=<id>');

  const file = path.resolve(process.cwd(), `image-backup-removed-${removeId}`, 'listing.json');
  const { title } = await removeDuplicateListing({
    adminDb: connect().adminDb,
    removeId,
    keepId,
    dryRun,
    backup: async (docId, data) => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify({ docId, data }));
    },
  });
  console.log(
    dryRun
      ? `Trial run: "${title}" (${removeId}) is safe to remove. Nothing was changed. Add --execute to remove it.`
      : `Removed "${title}" (${removeId}). A copy is saved in ${file}`
  );
}

main().catch((err) => {
  console.error(err?.message || err);
  process.exit(1);
});
