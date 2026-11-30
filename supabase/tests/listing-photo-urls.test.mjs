import test from 'node:test';
import assert from 'node:assert/strict';
import { createHandler } from '../functions/listing-photo-urls/handler.mjs';

const projectUrl = 'https://abababababababababab.supabase.co';
const site = 'https://oneoftwo.invalid';
const published = '11111111-1111-4111-8111-111111111111';
const draft = '22222222-2222-4222-8222-222222222222';
const legacy = '33333333-3333-4333-8333-333333333333';
const unexpected = '44444444-4444-4444-8444-444444444444';
const path = `photos/${legacy}.jpg`;
const backendKey = 'sb_secret_fake_fixture';
const rpcPath = '/rest/v1/rpc/oneoftwo_published_listing_photo_paths';

function request(body, origin = site) {
  return new Request(site, { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify(body) });
}

test('signs opaque objects returned by the restricted RPC, and exposes no metadata', async () => {
  const handler = createHandler({ projectUrl, storageKey: backendKey, allowedOrigins: site,
    async fetchImpl(url, options) {
      assert.equal(url.origin, projectUrl);
      assert.equal(options.headers.apikey, backendKey);
      assert.equal(options.headers['Content-Type'], 'application/json');
      assert.equal(options.method, 'POST');
      assert.equal(options.redirect, 'error');
      if (url.pathname === rpcPath) {
        assert.equal(url.search, '');
        assert.deepEqual(JSON.parse(options.body), { listing_ids: [published, draft, legacy, unexpected] });
        return Response.json([
          { id: published, image_path: path },
          { id: draft, image_path: `photos/${draft}.jpg`, publication_status: 'draft' },
          { id: legacy, image_path: `${draft}/${legacy}.jpg` },
          { id: unexpected, image_path: `photos/${unexpected}.jpg`, user_id: 'ignore-me' }
        ]);
      }
      assert.equal(url.pathname, '/storage/v1/object/sign/listing-images');
      assert.deepEqual(JSON.parse(options.body), { paths: [path], expiresIn: 300 });
      return Response.json([{ path, signedURL: `/object/sign/listing-images/${path}?token=fixture` }]);
    }
  });
  const response = await handler(request({ listingIds: [published, published, draft, legacy, unexpected] }));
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
      if (url.pathname === rpcPath) {
        return Response.json([{ id: published, image_path: path }]);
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

test('never calls Storage for an empty, overlong or denied RPC response', async () => {
  for (const [result, status, body] of [
    [Response.json([]), 200, { photos: [] }],
    [Response.json([{ id: published, image_path: path }, { id: draft, image_path: path }]), 503,
      { error: 'photos_unavailable' }],
    [Response.json({ details: backendKey }, { status: 403 }), 503, { error: 'photos_unavailable' }]
  ]) {
    let requests = 0;
    const handler = createHandler({ projectUrl, storageKey: backendKey, allowedOrigins: site,
      fetchImpl(url) {
        requests++;
        assert.equal(url.pathname, rpcPath);
        return result;
      }
    });
    const response = await handler(request({ listingIds: [published] }));
    assert.equal(response.status, status);
    assert.deepEqual(await response.json(), body);
    assert.equal(requests, 1);
  }
});
