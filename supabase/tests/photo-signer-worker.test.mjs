import assert from 'node:assert/strict';
import test from 'node:test';
import { createWorker, trustedClientNetwork } from '../photo-signer/worker.mjs';

const signer = 'https://signer.invalid';
const site = 'https://site.invalid';
const project = 'abababababababababab';
const id = '11111111-1111-4111-8111-111111111111';
const photo = 'photos/22222222-2222-4222-8222-222222222222.png';
const network = '198.51.100.27';
const publicKey = 'sb_secret_local_fixture';
const hashKey = 'A'.repeat(43);
const route = '/listing-photo-urls';

function request({ ip = network, cloudflare = true, url = signer + route, method = 'POST', headers = {},
  body = JSON.stringify({ listingIds: [id] }) } = {}) {
  const result = new Request(url, { method, headers: { Origin: site, 'Content-Type': 'application/json',
    ...(ip ? { 'CF-Connecting-IP': ip } : {}), ...headers }, body: method === 'POST' ? body : undefined });
  if (cloudflare) Object.defineProperty(result, 'cf', { value: { colo: 'TEST' } });
  return result;
}

function fixture(decide = () => Response.json({ allowed: true })) {
  const seen = { upstream: [], decisions: [], logs: [] };
  const env = { PHOTO_SIGNING_ENABLED: 'true', PHOTO_SIGNER_PUBLIC_ORIGIN: signer, PHOTO_SITE_ORIGINS: site,
    SUPABASE_PROJECT_REF: project, PHOTO_SUPABASE_KEY: publicKey, PHOTO_CLIENT_HASH_KEY: hashKey,
    PHOTO_QUOTA: { idFromName: name => name, get: name => {
      assert.equal(name, 'photo-signing-budget');
      return { fetch(url, options) {
        assert.equal(url, 'https://quota.internal/reserve');
        assert.equal(options.method, 'POST');
        const payload = JSON.parse(options.body);
        assert.deepEqual(Object.keys(payload).sort(), ['client', 'images']);
        assert.match(payload.client, /^[0-9a-f]{64}$/);
        seen.decisions.push(payload);
        return decide(payload);
      } };
    } } };
  const worker = createWorker({ log: entry => seen.logs.push(entry), fetchImpl(url, options) {
    assert.equal(url.origin, `https://${project}.supabase.co`);
    assert.equal(options.headers.apikey, publicKey);
    assert.equal(options.redirect, 'manual');
    seen.upstream.push(url.pathname);
    if (url.pathname.startsWith('/rest/')) return Response.json([{ id, image_path: photo }]);
    assert.deepEqual(JSON.parse(options.body), { paths: [photo], expiresIn: 120 });
    return Response.json([{ path: photo, signedURL: `/object/sign/listing-images/${photo}?token=fixture-url-token` }]);
  } });
  return { env, seen, worker };
}

test('limits distinct requested IDs before any lookup and returns a readable Retry-After', async () => {
  for (const scope of ['client', 'global']) {
    const { env, seen, worker } = fixture(() => Response.json({ allowed: false, scope, retryAfter: 37 }));
    const response = await worker(request({ body: JSON.stringify({ listingIds: [id, id] }) }), env);
    assert.equal(response.status, 429);
    assert.equal(response.headers.get('retry-after'), '37');
    assert.equal(response.headers.get('access-control-expose-headers'), 'Retry-After');
    assert.equal(response.headers.get('access-control-allow-origin'), site);
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
    assert.deepEqual(await response.json(), { error: 'rate_limited' });
    assert.equal(seen.decisions[0].images, 1);
    assert.deepEqual(seen.upstream, []);
    assert.equal(JSON.parse(seen.logs[0]).outcome, `quota_${scope}`);
  }
});

test('fails closed on a malformed quota response, binding failure, or the emergency stop', async () => {
  for (const decide of [() => Response.json({ allowed: false, scope: 'client', retryAfter: '1' }),
    () => new Response(null, { status: 500 }), () => { throw Error('unlogged detail'); }]) {
    const { env, seen, worker } = fixture(decide);
    assert.equal((await worker(request(), env)).status, 503);
    assert.deepEqual(seen.upstream, []);
    assert.equal(JSON.parse(seen.logs[0]).outcome, 'quota_unavailable');
  }
  const { env, seen, worker } = fixture();
  assert.equal((await worker(request(), { ...env, PHOTO_SIGNING_ENABLED: 'false' })).status, 503);
  assert.equal((await worker(request(), { ...env, PHOTO_QUOTA: undefined })).status, 503);
  assert.deepEqual(seen.decisions, []);
  assert.deepEqual(seen.upstream, []);
});

test('rejects spoofable or absent ingress identity without using forwarded client headers', async () => {
  const { env, seen, worker } = fixture();
  const spoofed = { 'X-Forwarded-For': '203.0.113.42', 'X-Real-IP': '203.0.113.58', 'True-Client-IP': '203.0.113.61' };
  for (const options of [{ ip: null, headers: spoofed }, { cloudflare: false }, { headers: { 'CF-Worker': 'fixture.invalid' } },
    { ip: '198.51.100.27, 203.0.113.41' }, { ip: '2a06:98c0:3600::103' }]) {
    assert.equal((await worker(request(options), env)).status, 403);
  }
  assert.deepEqual(seen.decisions, []);
  assert.deepEqual(seen.upstream, []);
  assert.equal((await worker(request({ headers: spoofed }), env)).status, 200);
  assert.equal((await worker(request(), env)).status, 200);
  assert.equal(seen.decisions[0].client, seen.decisions[1].client);
  assert.equal(trustedClientNetwork(request({ ip: '::ffff:198.51.100.27' })), trustedClientNetwork(request()));
  assert.equal(trustedClientNetwork(request({ ip: '2001:0DB8:0000:1234::1234' })),
    trustedClientNetwork(request({ ip: '2001:db8:0:1234:aaaa:aaaa:aaaa:aaaa' })));
  assert.notEqual(trustedClientNetwork(request({ ip: '2001:db8:0:1235::1' })),
    trustedClientNetwork(request({ ip: '2001:db8:0:1234::1' })));
});

test('keeps strict body and ID bounds and excludes preflights and alternate routes from upstream work', async () => {
  const { env, seen, worker } = fixture();
  const body = JSON.stringify({ listingIds: [id] });
  const padded = body.padEnd(4096);
  const bodyWithoutLength = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(padded + ' ')); c.close(); } });
  // Node's Fetch implementation needs duplex for a streamed request body.
  const oversized = new Request(signer + route, { method: 'POST', duplex: 'half', body: bodyWithoutLength,
    headers: { 'Content-Type': 'application/json' } });
  for (const req of [request({ body: JSON.stringify({ listingIds: Array(51).fill(id) }) }),
    request({ headers: { 'Content-Length': '4097' } }), request({ headers: { 'Content-Encoding': 'gzip' } }), oversized]) {
    assert.equal((await worker(req, env)).status, 400);
  }
  assert.equal((await worker(request({ method: 'OPTIONS' }), env)).status, 204);
  assert.equal((await worker(request({ headers: { Origin: 'https://unknown.invalid' } }), env)).status, 403);
  for (const url of [signer + route + '/', signer + route + '?a=1', 'https://alternate.invalid' + route]) {
    assert.equal((await worker(request({ url }), env)).status, 404);
  }
  assert.deepEqual(seen.decisions, []);
  assert.deepEqual(seen.upstream, []);
  assert.equal((await worker(request({ body: padded }), env)).status, 200);
});

test('records only aggregate counts, without caller, credentials, IDs, paths, or signed URLs', async () => {
  const { env, seen, worker } = fixture();
  const response = await worker(request({ headers: { Authorization: 'Bearer fixture-access-token' } }), env);
  assert.equal(response.status, 200);
  assert.equal((await response.json()).photos.length, 1);
  assert.deepEqual(JSON.parse(seen.logs[0]), { event: 'photo_signer', status: 200, outcome: 'signed',
    requested: 1, signed: 1, delivered: 1, dbReads: 2, storageCalls: 1 });
  for (const privateValue of [publicKey, hashKey, network, id, photo, seen.decisions[0].client, 'fixture-url-token', 'fixture-access-token']) {
    assert.equal(seen.logs.some(log => log.includes(privateValue)), false);
  }
});
