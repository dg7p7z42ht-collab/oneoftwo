import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const uuid = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const sourcePattern = new RegExp(`^(?:photos|${uuid})/${uuid}\\.(jpg|png|webp)$`);
const targetPattern = new RegExp(`^photos/${uuid}\\.(jpg|png|webp)$`);
const mimeTypes = { jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp' };
const maxPhotoBytes = 10 * 1024 * 1024;

class CopyError extends Error {}

function projectOrigin(projectUrl, projectRef) {
  if (!/^[a-z0-9]{20}$/.test(projectRef ?? '')) {
    throw new CopyError('Enter the 20-character Supabase project reference from the dashboard.');
  }
  const origin = `https://${projectRef}.supabase.co`;
  if (projectUrl !== origin && projectUrl !== `${origin}/`) {
    throw new CopyError('The Supabase HTTPS origin does not match the confirmed project reference.');
  }
  return origin;
}

function credentialHeaders(key, projectRef) {
  if (typeof key === 'string' && /^sb_secret_[A-Za-z0-9_-]+$/.test(key) && key === key.trim()) {
    return { apikey: key };
  }
  if (typeof key === 'string' && /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(key) && key === key.trim()) {
    try {
      const [header, payload] = key.split('.', 2).map(part => JSON.parse(Buffer.from(part, 'base64url').toString('utf8')));
      // The Storage gateway checks the signature on the first authenticated request.
      if (header.alg === 'HS256' && payload.role === 'service_role' && payload.ref === projectRef) {
        return { apikey: key, Authorization: `Bearer ${key}` };
      }
    } catch {
      // Reject invalid legacy JWT shape without logging any of its contents.
    }
  }
  throw new CopyError('Set ONEOFTWO_PHOTO_STORAGE_KEY to a backend secret key or a legacy service_role key for this project.');
}

function validateManifest(manifest) {
  if (!Array.isArray(manifest)) throw new CopyError('The private copy manifest must be a JSON array.');
  const sources = new Set();
  const targets = new Set();
  const entries = manifest.map((entry, index) => {
    if (!entry || typeof entry !== 'object' || Object.keys(entry).length !== 2) {
      throw new CopyError(`Manifest entry ${index + 1} must contain sourcePath and targetPath.`);
    }
    const { sourcePath, targetPath } = entry;
    const source = typeof sourcePath === 'string' && sourcePattern.exec(sourcePath);
    const target = typeof targetPath === 'string' && targetPattern.exec(targetPath);
    if (!source || source[0] !== sourcePath || !target || target[0] !== targetPath || source[1] !== target[1]) {
      throw new CopyError(`Manifest entry ${index + 1} has an invalid photo path or incompatible extension.`);
    }
    if (sources.has(sourcePath) || targets.has(targetPath)) {
      throw new CopyError(`Manifest entry ${index + 1} repeats a source or target.`);
    }
    sources.add(sourcePath);
    targets.add(targetPath);
    return { sourcePath, targetPath, mimeType: mimeTypes[source[1]] };
  });
  if (entries.some(({ sourcePath, targetPath }) => sourcePath !== targetPath && sources.has(targetPath))) {
    throw new CopyError('A copy target is also another entry’s source.');
  }
  return entries;
}

function objectUrl(origin, path, download) {
  const prefix = download ? 'object/authenticated' : 'object';
  const url = new URL(`/storage/v1/${prefix}/listing-images/${path}`, origin);
  if (download) url.searchParams.set('cacheNonce', randomUUID());
  return url;
}

async function readBytes(response, limit) {
  if (!response.body) throw new CopyError('Storage returned an empty response body.');
  const chunks = [];
  let total = 0;
  for await (const chunk of response.body) {
    total += chunk.length;
    if (total > limit) throw new CopyError('A Storage response exceeded the allowed size.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, total);
}

async function storageError(response, status, codes) {
  if (![400, status].includes(response.status)) {
    await response.body?.cancel();
    return false;
  }
  try {
    const body = JSON.parse(await readBytes(response, 16 * 1024));
    const reported = Number(body.statusCode ?? body.httpStatusCode ?? response.status);
    const legacy = String(body.error ?? '').toLowerCase();
    return reported === status && (codes.includes(body.code) || codes.includes(legacy));
  } catch {
    return false;
  }
}

async function downloadPhoto(request, path, mimeType, optional = false) {
  const response = await request(path, 'GET', {
    'Accept-Encoding': 'identity',
    'Cache-Control': 'no-cache'
  });
  if (response.status !== 200) {
    if (optional && await storageError(response, 404, ['NoSuchKey', 'not_found', 'object not found'])) {
      return null;
    }
    if (!optional) await response.body?.cancel();
    throw new CopyError(`Storage download failed (HTTP ${response.status}).`);
  }
  const encoding = response.headers.get('content-encoding');
  const expectedSize = response.headers.get('content-length');
  if (response.headers.get('content-type') !== mimeType || (encoding && encoding !== 'identity')) {
    await response.body?.cancel();
    throw new CopyError('A Storage object has an unexpected content type or encoding.');
  }
  if (expectedSize !== null && (!/^\d+$/.test(expectedSize) || Number(expectedSize) > maxPhotoBytes)) {
    await response.body?.cancel();
    throw new CopyError('A photo has an invalid or excessive declared size.');
  }
  const bytes = await readBytes(response, maxPhotoBytes);
  if (!bytes.length || (expectedSize !== null && bytes.length !== Number(expectedSize))) {
    throw new CopyError('A photo is empty or its size does not match the download headers.');
  }
  return { bytes, sha256: createHash('sha256').update(bytes).digest('hex') };
}

export async function copyPhotos({ projectUrl, projectRef, manifest, key, fetchImpl = fetch }) {
  const origin = projectOrigin(projectUrl, projectRef);
  const auth = credentialHeaders(key, projectRef);
  const entries = validateManifest(manifest);
  const receipts = [];
  function request(path, method, headers, body) {
    return fetchImpl(objectUrl(origin, path, method === 'GET'), {
      method, headers: { ...auth, ...headers }, body, redirect: 'error', signal: AbortSignal.timeout(60_000)
    });
  }
  for (const [index, { sourcePath, targetPath, mimeType }] of entries.entries()) {
    try {
      const source = await downloadPhoto(request, sourcePath, mimeType);
      if (sourcePath !== targetPath) {
        let target = await downloadPhoto(request, targetPath, mimeType, true);
        if (!target) {
          const response = await request(targetPath, 'POST', {
            'Content-Type': mimeType,
            'x-upsert': 'false'
          }, source.bytes);
          if (response.ok) await response.body?.cancel();
          else if (!await storageError(response, 409, ['ResourceAlreadyExists', 'already_exists', 'duplicate'])) {
            throw new CopyError(`Storage upload failed (HTTP ${response.status}).`);
          }
          target = await downloadPhoto(request, targetPath, mimeType);
        }
        if (source.bytes.length !== target.bytes.length || source.sha256 !== target.sha256) {
          throw new CopyError('Source and target differ in size or SHA-256.');
        }
      }
      receipts.push({ sourcePath, targetPath, sha256: source.sha256, size: source.bytes.length, mimeType });
    } catch (error) {
      const detail = error instanceof CopyError ? error.message : 'Storage request or verification failed.';
      throw new CopyError(`Manifest entry ${index + 1}: ${detail}`);
    }
  }
  return receipts;
}

async function main() {
  if (process.argv.length !== 5) {
    throw new CopyError('Usage: node supabase/photos-copy.mjs <Supabase HTTPS origin> <confirmed project reference> <private manifest.json>');
  }
  const [, , projectUrl, projectRef, manifestPath] = process.argv;
  let manifest;
  try {
    manifest = JSON.parse((await readFile(manifestPath, 'utf8')).replace(/^\uFEFF/, ''));
  } catch {
    throw new CopyError('The private manifest could not be read or does not contain valid JSON.');
  }
  const receipts = await copyPhotos({ projectUrl, projectRef, manifest, key: process.env.ONEOFTWO_PHOTO_STORAGE_KEY });
  process.stdout.write(`${JSON.stringify(receipts, null, 2)}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error(error instanceof CopyError ? error.message : 'Storage copy failed.');
    process.exitCode = 1;
  });
}
