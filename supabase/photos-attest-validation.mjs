import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { validatePhoto, MAX_PHOTO_BYTES } from './functions/_shared/photo-validation.mjs';

const uuid = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const idPattern = new RegExp('^' + uuid + '$');
const pathPattern = new RegExp('^photos/' + uuid + '[.](jpg|png|webp)$');
const mime = { jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp' };

function isValidInventory(entries) {
  return Array.isArray(entries) && new Set(entries.map(entry => entry?.path)).size === entries.length &&
    entries.every(entry => entry && typeof entry.path === 'string' && pathPattern.test(entry.path) &&
      typeof entry.objectId === 'string' && idPattern.test(entry.objectId) &&
      typeof entry.objectVersion === 'string' && /^[A-Za-z0-9._-]{1,128}$/.test(entry.objectVersion) &&
      typeof entry.sha256 === 'string' && /^[0-9a-f]{64}$/.test(entry.sha256) &&
      Number.isInteger(entry.size) && entry.size >= 1 && entry.size <= MAX_PHOTO_BYTES &&
      entry.mimeType === mime[entry.path.split('.').at(-1)]);
}

export async function makeValidationReceipts({ entries, getPhoto }) {
  if (!isValidInventory(entries)) throw new Error('Invalid private photo validation inventory.');
  const receipts = [];
  for (const [index, entry] of entries.entries()) {
    try {
      const response = await getPhoto(entry.path);
      if (!response.ok || !response.body || response.headers.get('content-type') !== entry.mimeType ||
        ![null, 'identity'].includes(response.headers.get('content-encoding'))) {
        await response.body?.cancel();
        throw new Error();
      }
      const reader = response.body.getReader();
      const bytes = new Uint8Array(entry.size);
      let offset = 0;
      try {
        for (;;) {
          const part = await reader.read();
          if (part.done) break;
          if (offset + part.value.length > bytes.length) {
            void reader.cancel().catch(() => {});
            throw new Error();
          }
          bytes.set(part.value, offset);
          offset += part.value.length;
        }
      } finally { reader.releaseLock(); }
      if (offset !== bytes.length || createHash('sha256').update(bytes).digest('hex') !== entry.sha256) throw new Error();
      await validatePhoto(bytes, entry.path.split('.').at(-1), entry.mimeType);
      receipts.push({
        path: entry.path, objectId: entry.objectId, objectVersion: entry.objectVersion,
        sha256: entry.sha256, size: entry.size, mimeType: entry.mimeType
      });
    } catch {
      throw new Error('Photo ' + (index + 1) + ' does not match the authorized backup or could not be decoded.');
    }
  }
  return receipts;
}

function privateHeaders(key, ref) {
  if (/^sb_secret_[A-Za-z0-9_-]+$/.test(key ?? '')) return { apikey: key };
  if (/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(key ?? '')) {
    try {
      const claims = JSON.parse(Buffer.from(key.split('.')[1], 'base64url').toString('utf8'));
      if (claims.role === 'service_role' && claims.ref === ref) return { apikey: key, Authorization: 'Bearer ' + key };
    } catch { /* Missing or invalid scoped credentials. */ }
  }
  throw new Error('A server credential for the confirmed project is required.');
}

async function main() {
  const [, , url, ref, inventory] = process.argv;
  if (process.argv.length !== 5 || !/^[a-z0-9]{20}$/.test(ref ?? '') || url !== 'https://' + ref + '.supabase.co') {
    throw new Error('Usage: photos-attest-validation.mjs <canonical-project-url> <project-ref> <private-inventory.json>');
  }
  const headers = privateHeaders(process.env.ONEOFTWO_PHOTO_STORAGE_KEY, ref);
  const entries = JSON.parse((await readFile(inventory, 'utf8')).replace(/^\uFEFF/, ''));
  const receipts = await makeValidationReceipts({ entries, getPhoto(path) {
    const request = new URL('/storage/v1/object/authenticated/listing-images/' + path, url);
    request.searchParams.set('verification', randomUUID());
    return fetch(request, { headers: { ...headers, 'Accept-Encoding': 'identity', 'Cache-Control': 'no-cache' },
      redirect: 'error', signal: AbortSignal.timeout(15000) });
  } });
  process.stdout.write(JSON.stringify(receipts) + '\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error(/^(?:Usage: photos-attest|Invalid private|A server credential|Photo [0-9]+ does not match)/.test(error.message)
      ? error.message : 'Could not produce private photo validation receipts.');
    process.exitCode = 1;
  });
}
