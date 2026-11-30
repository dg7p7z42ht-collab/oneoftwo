import test from 'node:test';
import assert from 'node:assert/strict';
import { createHandler } from '../functions/listing-photo-urls/handler.mjs';

const projectUrl = 'https://abababababababababab.supabase.co';
const site = 'https://oneoftwo.invalid';
const published = '11111111-1111-4111-8111-111111111111';
const draft = '22222222-2222-4222-8222-222222222222';
const legacy = '33333333-3333-4333-8333-333333333333';
const path = `photos/${legacy}.jpg`;
const backendKey = 'sb_secret_fake_fixture';

function request(body, origin = site) {
  return new Request(site, { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify(body) });
}

test('signs only requested published opaque objects, and exposes no metadata', async () => {
  const handler = createHandler({ projectUrl, storageKey: backendKey, allowedOrigins: site,
    async fetchImpl(url, options) {
      assert.equal(url.origin, projectUrl);
      assert.equal(options.headers.apikey, backendKey);
      assert.equal(options.redirect, 'error');
      if (url.pathname === '/rest/v1/listings') {
        assert.equal(url.searchParams.get('publication_status'), 'eq.published');
        assert.equal(url.searchParams.get('id'), `in.(${published},${draft},${legacy})`);
        return Response.json([
          { id: published, publication_status: 'published', image_path: path, user_id: 'ignore-me' },
          { id: draft, publication_status: 'draft', image_path: `photos/${draft}.jpg` },
          { id: legacy, publication_status: 'published', image_path: `${draft}/${legacy}.jpg` }
        ]);
      }
      assert.equal(url.pathname, '/storage/v1/object/sign/listing-images');
      assert.deepEqual(JSON.parse(options.body), { paths: [path], expiresIn: 300 });
      return Response.json([{ path, signedURL: `/object/sign/listing-images/${path}?token=fixture` }]);
    }
  });
  const response = await handler(request({ listingIds: [published, published, draft, legacy] }));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
  assert.deepEqual(await response.json(), { photos: [{ id: published,
    url: `${projectUrl}/storage/v1/object/sign/listing-images/${path}?token=fixture` }] });
});

test('rejects unexpected origins, payload fields, invalid IDs and oversized requests', async () => {
  const handler = createHandler({ projectUrl, storageKey: backendKey, allowedOrigins: site,
    fetchImpl() { assert.fail('Invalid input reached the backend'); } });
  const origin = await handler(request({ listingIds: [published] }, 'https://other.invalid'));
  assert.equal(origin.status, 403);
  for (const body of [{ listingIds: [published], path }, { listingIds: ['../foreign'] },
    { listingIds: Array(51).fill(published) }, { listingIds: ['x'.repeat(4096)] }]) {
    assert.equal((await handler(request(body))).status, 400);
  }
  const options = await handler(new Request(site, { method: 'OPTIONS', headers: { Origin: site } }));
  assert.equal(options.status, 204);
  assert.equal(options.headers.get('access-control-allow-origin'), site);
});

test('drops a signed response naming a different object and sanitizes backend failures', async () => {
  const handler = createHandler({ projectUrl, storageKey: backendKey, allowedOrigins: site,
    fetchImpl(url) {
      if (url.pathname === '/rest/v1/listings') {
        return Response.json([{ id: published, publication_status: 'published', image_path: path }]);
      }
      return Response.json([{ path, signedURL: `/object/sign/listing-images/photos/${draft}.jpg?token=wrong` }]);
    }
  });
  assert.deepEqual(await (await handler(request({ listingIds: [published] }))).json(), { photos: [] });
  const failing = createHandler({ projectUrl, storageKey: backendKey, allowedOrigins: site,
    fetchImpl() { throw new Error(backendKey); } });
  const r = await failing(request({ listingIds: [published] }));
  assert.equal(r.status, 503);
  assert.deepEqual(await r.json(), { error: 'photos_unavailable' });
});
