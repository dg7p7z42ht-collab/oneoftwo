import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const source = await readFile(new URL('../../listings-data.js', import.meta.url), 'utf8');
const projectOrigin = 'https://abcdefghijklmnopqrst.supabase.co';
const endpoint = 'https://photos.example.test/listing-photo-urls';
const photoPath = 'photos/10000000-0000-4000-8000-000000000001.png';
const signedPhoto = `${projectOrigin}/storage/v1/object/sign/listing-images/${photoPath}?token=synthetic`;
const listings = Array.from({ length: 111 }, (_, index) => ({
  id: `20000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`
}));

function harness({ configured, protocol = 'https:', mode = 'opaque', reply, legacyRows = [] } = {}) {
  const calls = [];
  const legacyPaths = [];
  const client = {
    supabaseUrl: projectOrigin,
    async rpc(name) {
      assert.equal(name, 'oneoftwo_listing_photo_read_mode');
      return { data: mode };
    },
    functions: {
      invoke() { assert.fail('The browser must never call the old Edge signer.'); }
    },
    from(table) {
      assert.equal(mode, 'legacy');
      assert.equal(table, 'listings');
      return {
        select() { return this; },
        eq(field, value) {
          assert.equal(field, 'publication_status');
          assert.equal(value, 'published');
          return this;
        },
        async in(field, ids) {
          assert.equal(field, 'id');
          return { data: legacyRows.filter(row => ids.includes(row.id)) };
        }
      };
    },
    storage: {
      from(bucket) {
        assert.equal(mode, 'legacy');
        assert.equal(bucket, 'listing-images');
        return {
          async createSignedUrls(paths, lifetime) {
            assert.equal(lifetime, 3600);
            legacyPaths.push(...paths);
            return { data: [{ path: photoPath, signedUrl: signedPhoto }] };
          }
        };
      }
    }
  };
  const browser = runInNewContext(source + '\nOneOfTwoListings;', {
    URL,
    window: { OneOfTwoPhotoSignerUrl: configured, location: { protocol } },
    async fetch(url, options) {
      const { listingIds } = JSON.parse(options.body);
      calls.push({ url, options, listingIds });
      assert.ok(reply, 'A request must not be sent.');
      return reply(listingIds, calls.length);
    }
  });
  return { calls, legacyPaths, imageUrls: rows => browser.imageUrls(client, rows) };
}

test('opaque listing URLs use the configured public signer without Supabase credentials', async () => {
  const { calls, imageUrls } = harness({
    configured: endpoint,
    reply: ids => Response.json({ photos: [
      { id: ids[0], url: signedPhoto },
      { id: ids[1], url: signedPhoto.replace(projectOrigin, 'https://another.example.test') },
      { id: ids[2], url: signedPhoto.replace(photoPath, 'old/path.png') },
      { id: ids[3], url: signedPhoto + '&another=parameter' },
      { id: listings[25].id, url: signedPhoto }
    ] })
  });
  const urls = await imageUrls([...listings.slice(0, 5), listings[0], { id: 'invalid' }]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, endpoint);
  assert.equal(calls[0].options.method, 'POST');
  assert.equal(calls[0].options.credentials, 'omit');
  assert.equal(calls[0].options.cache, 'no-store');
  assert.equal(calls[0].options.redirect, 'error');
  assert.equal(calls[0].options.referrerPolicy, 'no-referrer');
  assert.deepEqual(Object.entries(calls[0].options.headers), [['Content-Type', 'application/json']]);
  assert.deepEqual(calls[0].listingIds, listings.slice(0, 5).map(row => row.id));
  assert.equal(urls.get(listings[0].id), signedPhoto);
  assert.equal(urls.get(listings[25].id), undefined);
  for (const row of listings.slice(1, 5)) assert.equal(urls.get(row.id), null);
});

test('429 preserves earlier images and stops sending later batches without retrying', async () => {
  const { calls, imageUrls } = harness({
    configured: endpoint,
    reply: (ids, index) => index === 1
      ? Response.json({ photos: [{ id: ids[0], url: signedPhoto }] })
      : Response.json({ error: 'rate_limited' }, { status: 429, headers: { 'Retry-After': '60' } })
  });
  const urls = await imageUrls(listings);
  assert.deepEqual(calls.map(call => call.listingIds.length), [50, 50]);
  assert.ok(calls.every(call => Buffer.byteLength(call.options.body) <= 4096));
  assert.equal(urls.get(listings[0].id), signedPhoto);
  assert.equal(urls.get(listings[50].id), null);
  assert.equal(urls.get(listings[100].id), null);
});

test('missing and invalid signer configuration fails closed without invoking the Edge function', async () => {
  for (const configured of [
    undefined, 'file:///listing-photo-urls', endpoint.replace('https:', 'http:'),
    '/listing-photo-urls', endpoint + '?', endpoint + '#', endpoint + '/other',
    endpoint.replace('https://', 'https://guest@'), projectOrigin + '/functions/v1/listing-photo-urls'
  ]) {
    const { calls, imageUrls } = harness({ configured });
    const urls = await imageUrls(listings.slice(0, 1));
    assert.equal(urls.get(listings[0].id), null);
    assert.equal(calls.length, 0);
  }
  const filePage = harness({ configured: endpoint, protocol: 'file:' });
  assert.equal((await filePage.imageUrls(listings.slice(0, 1))).get(listings[0].id), null);
  assert.equal(filePage.calls.length, 0);
});

test('legacy mode keeps direct signed-photo handling without using the new endpoint', async () => {
  const { calls, imageUrls, legacyPaths } = harness({
    configured: endpoint,
    mode: 'legacy',
    legacyRows: [{ id: listings[0].id, image_path: photoPath, image_url: null }]
  });
  const urls = await imageUrls(listings.slice(0, 2));
  assert.equal(urls.get(listings[0].id), signedPhoto);
  assert.equal(urls.get(listings[1].id), null);
  assert.equal(calls.length, 0);
  assert.deepEqual(legacyPaths, [photoPath]);
});
