import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Miniflare } from 'miniflare';

const origin = 'https://signer.invalid';
const sites = ['https://site.invalid', 'https://preview.invalid'];
const fixtureProject = 'abababababababababab';
const fixtureKey = 'sb_secret_workerd_fixture';
const ids = Array.from({ length: 50 }, (_, index) => `11111111-1111-4111-8111-${String(index).padStart(12, '0')}`);
const paths = ids.map(id => `photos/${id}.png`);
const rows = ids.map((id, index) => ({ id, image_path: paths[index] }));

const wholeSecondUtc = ms => new Date(ms).toISOString().replace('.000Z', 'Z');

function createRuntimeTrial(end, outboundService) {
  return new Miniflare({
    host: '127.0.0.1', port: 0, cf: false, modules: true, modulesRoot: fileURLToPath(new URL('../', import.meta.url)),
    scriptPath: fileURLToPath(new URL('./entry.mjs', import.meta.url)), compatibilityDate: '2025-11-01',
    durableObjects: { PHOTO_QUOTA: { className: 'PhotoQuota', useSQLite: true } },
    bindings: { PHOTO_SIGNING_ENABLED: 'true', PHOTO_SIGNER_PUBLIC_ORIGIN: origin, PHOTO_SITE_ORIGINS: sites.join(','),
      PHOTO_SIGNING_TRIAL_START_UTC: wholeSecondUtc(end - 180_000), PHOTO_SIGNING_TRIAL_END_UTC: wholeSecondUtc(end),
      SUPABASE_PROJECT_REF: fixtureProject, PHOTO_SUPABASE_KEY: fixtureKey },
    // Every outbound request is serviced by this mock. The runtime cannot contact a hosted project.
    async outboundService(request) {
      const url = new URL(request.url);
      assert.equal(url.origin, `https://${fixtureProject}.supabase.co`);
      assert.equal(request.headers.get('apikey'), fixtureKey);
      return outboundService(url.pathname, await request.json());
    }
  });
}

function request(worker, index = 0, listingIds = ids) {
  return worker.dispatchFetch(origin + '/listing-photo-urls', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: sites[index % sites.length],
      'X-Client-Info': `synthetic-fixture-${index}` },
    body: JSON.stringify({ listingIds })
  });
}

const lookupPath = '/rest/v1/rpc/oneoftwo_published_listing_photo_paths';
const signingPath = '/storage/v1/object/sign/listing-images';
const signatures = photoPaths => Response.json(photoPaths.map(path => ({
  path, signedURL: `/object/sign/listing-images/${path}?token=synthetic`
})));

let reads = 0;
let signs = 0;
const worker = createRuntimeTrial(Math.floor(Date.now() / 1000) * 1000 + 60_000, (pathname, body) => {
  if (pathname === lookupPath) {
    assert.deepEqual(body.listing_ids, ids);
    reads++;
    return Response.json(rows);
  }
  assert.equal(pathname, signingPath);
  assert.deepEqual(body, { paths, expiresIn: 120 });
  signs++;
  return signatures(paths);
});

try {
  const requests = 30;
  const responses = await Promise.all(Array.from({ length: requests }, (_, index) => request(worker, index)));
  const accepted = responses.filter(response => response.status === 200);
  const denied = responses.filter(response => response.status === 429);
  assert.equal(accepted.length, 24);
  assert.equal(denied.length, requests - accepted.length);
  for (const [index, response] of responses.entries()) {
    assert.equal(response.headers.get('access-control-allow-origin'), sites[index % sites.length]);
  }
  for (const response of accepted) {
    const body = await response.json();
    assert.deepEqual(body.photos.map(photo => photo.id), ids);
  }
  for (const response of denied) {
    assert.match(response.headers.get('retry-after'), /^[1-9]\d*$/);
    assert.deepEqual(await response.json(), { error: 'rate_limited' });
  }
  assert.equal(reads, 48);
  assert.equal(signs, 24);
  console.log(JSON.stringify({ workerd: 'ok', accepted: accepted.length, rateLimited: denied.length,
    reservedPhotoSlots: accepted.length * ids.length, upstreamReads: reads, storageSigningBatches: signs }));
} finally {
  await worker.dispose();
}

const deadline = Math.ceil(Date.now() / 1000) * 1000 + 5_000;
let lookupCalls = 0;
const signingStarts = [];
const trial = createRuntimeTrial(deadline, async (pathname, body) => {
  if (pathname === lookupPath) {
    assert.deepEqual(body.listing_ids, [ids[0]]);
    lookupCalls++;
    return Response.json([rows[0]]);
  }
  assert.equal(pathname, signingPath);
  assert.deepEqual(body, { paths: [paths[0]], expiresIn: 120 });
  signingStarts.push(Date.now());
  // Hold the mock response until after the same wall-clock deadline enforced by workerd.
  await delay(Math.max(0, deadline + 50 - Date.now()));
  return signatures([paths[0]]);
});

try {
  const inFlight = await request(trial, 0, [ids[0]]);
  assert.equal(inFlight.status, 503);
  assert.deepEqual(await inFlight.json(), { error: 'photos_unavailable' });
  assert.equal(signingStarts.length, 1);
  assert.ok(signingStarts[0] < deadline, 'the Storage mock started before the end of the trial');

  await delay(Math.max(0, deadline - Date.now()));
  const late = await request(trial, 0, [ids[0]]);
  assert.equal(late.status, 503);
  assert.deepEqual(await late.json(), { error: 'photos_unavailable' });
  assert.equal(lookupCalls, 1);
  assert.equal(signingStarts.length, 1);
  console.log(JSON.stringify({ workerd: 'trial-expired', inFlightStatus: inFlight.status, lateStatus: late.status,
    upstreamReads: lookupCalls, storageSigningBatches: signingStarts.length, delivered: 0 }));
} finally {
  await trial.dispose();
}
