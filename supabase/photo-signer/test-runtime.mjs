import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { Miniflare } from 'miniflare';

const origin = 'https://signer.invalid';
const site = 'https://site.invalid';
const fixtureProject = 'abababababababababab';
const fixtureKey = 'sb_secret_workerd_fixture';
const fixturePath = 'photos/22222222-2222-4222-8222-222222222222.png';
const ids = Array.from({ length: 50 }, (_, index) => `11111111-1111-4111-8111-${String(index).padStart(12, '0')}`);
let reads = 0;
let signs = 0;
const worker = new Miniflare({
  host: '127.0.0.1', port: 0, modules: true, modulesRoot: fileURLToPath(new URL('../', import.meta.url)),
  scriptPath: fileURLToPath(new URL('./entry.mjs', import.meta.url)), compatibilityDate: '2025-11-01',
  durableObjects: { PHOTO_QUOTA: { className: 'PhotoQuota', useSQLite: true } },
  bindings: { PHOTO_SIGNING_ENABLED: 'true', PHOTO_SIGNER_PUBLIC_ORIGIN: origin, PHOTO_SITE_ORIGINS: site,
    SUPABASE_PROJECT_REF: fixtureProject, PHOTO_SUPABASE_KEY: fixtureKey, PHOTO_CLIENT_HASH_KEY: 'A'.repeat(43) },
  // Every outbound request is serviced by this mock. The runtime cannot contact a hosted project.
  async outboundService(request) {
    const url = new URL(request.url);
    assert.equal(url.origin, `https://${fixtureProject}.supabase.co`);
    assert.equal(request.headers.get('apikey'), fixtureKey);
    const body = await request.json();
    if (url.pathname === '/rest/v1/rpc/oneoftwo_published_listing_photo_paths') {
      reads++;
      assert.deepEqual(body.listing_ids, body.listing_ids.length === 1 ? [ids[0]] : ids);
      return Response.json([{ id: ids[0], image_path: fixturePath }]);
    }
    assert.equal(url.pathname, '/storage/v1/object/sign/listing-images');
    assert.deepEqual(body, { paths: [fixturePath], expiresIn: 120 });
    signs++;
    return Response.json([{ path: fixturePath, signedURL: `/object/sign/listing-images/${fixturePath}?token=synthetic` }]);
  }
});

try {
  const responses = await Promise.all(ids.slice(0, 8).map((_, index) => worker.dispatchFetch(origin + '/listing-photo-urls', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '198.51.100.27',
      'X-Forwarded-For': `203.0.113.${index + 1}`, Origin: site },
    body: JSON.stringify({ listingIds: ids }), cf: { colo: 'TEST' }
  })));
  const accepted = responses.filter(response => response.status === 200);
  const denied = responses.filter(response => response.status === 429);
  assert.equal(accepted.length, 2);
  assert.equal(denied.length, 6);
  for (const response of accepted) assert.equal((await response.json()).photos.length, 1);
  for (const response of denied) {
    assert.match(response.headers.get('retry-after'), /^[1-9]\d*$/);
    assert.deepEqual(await response.json(), { error: 'rate_limited' });
  }
  assert.equal(reads, 4);
  assert.equal(signs, 2);
  console.log(JSON.stringify({ workerd: 'ok', accepted: accepted.length, rateLimited: denied.length,
    upstreamReads: reads, storageSigningBatches: signs }));
} finally {
  await worker.dispose();
}
