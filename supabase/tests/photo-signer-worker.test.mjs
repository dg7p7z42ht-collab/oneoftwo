import assert from 'node:assert/strict';
import test from 'node:test';
import { createWorker } from '../photo-signer/worker.mjs';

const signer = 'https://signer.invalid';
const site = 'https://site.invalid';
const project = 'abababababababababab';
const id = '11111111-1111-4111-8111-111111111111';
const photo = 'photos/22222222-2222-4222-8222-222222222222.png';
const network = '198.51.100.27';
const publicKey = 'sb_secret_local_fixture';
const route = '/listing-photo-urls';
const trialStart = '2030-01-02T03:04:00Z';
const trialEnd = '2030-01-02T03:07:00Z';
const startTime = Date.parse(trialStart);
const endTime = Date.parse(trialEnd);

function request({ url = signer + route, method = 'POST', headers = {},
  body = JSON.stringify({ listingIds: [id] }) } = {}) {
  return new Request(url, { method, headers: { Origin: site, 'Content-Type': 'application/json', ...headers },
    body: method === 'POST' ? body : undefined });
}

function fixture(decide = () => Response.json({ allowed: true }), { now = () => startTime, receive } = {}) {
  const seen = { upstream: [], decisions: [], logs: [] };
  const env = { PHOTO_SIGNING_ENABLED: 'true', PHOTO_SIGNER_PUBLIC_ORIGIN: signer, PHOTO_SITE_ORIGINS: site,
    PHOTO_SIGNING_TRIAL_START_UTC: trialStart, PHOTO_SIGNING_TRIAL_END_UTC: trialEnd,
    SUPABASE_PROJECT_REF: project, PHOTO_SUPABASE_KEY: publicKey,
    PHOTO_QUOTA: { idFromName: name => name, get: name => {
      assert.equal(name, 'photo-signing-budget');
      return { fetch(url, options) {
        assert.equal(url, 'https://quota.internal/reserve');
        assert.equal(options.method, 'POST');
        assert.equal(options.redirect, 'manual');
        const payload = JSON.parse(options.body);
        assert.deepEqual(Object.keys(payload), ['images']);
        assert.ok(Number.isInteger(payload.images) && payload.images >= 1 && payload.images <= 50);
        seen.decisions.push(payload);
        return decide(payload);
      } };
    } } };
  const worker = createWorker({ now, log: entry => seen.logs.push(entry), fetchImpl(url, options) {
    assert.ok(seen.decisions.length > 0);
    assert.equal(url.origin, `https://${project}.supabase.co`);
    assert.equal(options.headers.apikey, publicKey);
    assert.equal(options.redirect, 'manual');
    seen.upstream.push(url.pathname);
    const isLookup = url.pathname.startsWith('/rest/');
    if (!isLookup) assert.deepEqual(JSON.parse(options.body), { paths: [photo], expiresIn: 120 });
    const response = isLookup ? Response.json([{ id, image_path: photo }])
      : Response.json([{ path: photo, signedURL: `/object/sign/listing-images/${photo}?token=fixture-url-token` }]);
    return receive ? receive(response, seen.upstream.length) : response;
  } });
  return { env, seen, worker };
}

test('limits distinct requested IDs before any lookup and returns a readable Retry-After', async () => {
  const { env, seen, worker } = fixture(() => Response.json({ allowed: false, scope: 'global', retryAfter: 37 }));
  const response = await worker(request({ body: JSON.stringify({ listingIds: [id, id] }) }), env);
  assert.equal(response.status, 429);
  assert.equal(response.headers.get('retry-after'), '37');
  assert.equal(response.headers.get('access-control-expose-headers'), 'Retry-After');
  assert.equal(response.headers.get('access-control-allow-origin'), site);
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
  assert.deepEqual(await response.json(), { error: 'rate_limited' });
  assert.deepEqual(seen.decisions, [{ images: 1 }]);
  assert.deepEqual(seen.upstream, []);
  assert.equal(JSON.parse(seen.logs[0]).outcome, 'quota_global');
});

test('requires a valid global quota receipt before accessing Supabase', async () => {
  for (const decide of [
    () => Response.json(null),
    () => Response.json({ allowed: 'true' }),
    () => Response.json({ allowed: true, retryAfter: 1 }),
    () => Response.json({ allowed: true }, { status: 201 }),
    () => new Response(null, { status: 302, headers: { Location: 'https://elsewhere.invalid/' } }),
    () => Response.json({ allowed: false, scope: 'client', retryAfter: 1 }),
    () => Response.json({ allowed: false, scope: 'global', retryAfter: '1' }),
    () => Response.json({ allowed: false, scope: 'global', retryAfter: 0 }),
    () => Response.json({ allowed: false, scope: 'global', retryAfter: 1, extra: true }),
    () => new Response('invalid JSON'),
    () => new Response(null, { status: 500 }),
    () => { throw Error('unlogged detail'); }
  ]) {
    const { env, seen, worker } = fixture(decide);
    assert.equal((await worker(request(), env)).status, 503);
    assert.deepEqual(seen.decisions, [{ images: 1 }]);
    assert.deepEqual(seen.upstream, []);
    assert.equal(JSON.parse(seen.logs[0]).outcome, 'quota_unavailable');
  }
  const { env, seen, worker } = fixture();
  assert.equal((await worker(request(), { ...env, PHOTO_QUOTA: undefined })).status, 503);
  assert.deepEqual(seen.decisions, []);
  assert.deepEqual(seen.upstream, []);
});

test('the emergency stop responds before reading upstream configuration or the quota binding', async () => {
  const { env, seen, worker } = fixture();
  const reads = [];
  const disabled = new Proxy({ ...env, PHOTO_SIGNING_ENABLED: 'false' }, { get(target, name) {
    reads.push(name);
    return target[name];
  } });
  const response = await worker(request(), disabled);
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { error: 'photos_unavailable' });
  assert.equal(response.headers.get('access-control-allow-origin'), site);
  assert.deepEqual([...new Set(reads)].sort(), ['PHOTO_SIGNER_PUBLIC_ORIGIN', 'PHOTO_SIGNING_ENABLED', 'PHOTO_SITE_ORIGINS']);
  assert.deepEqual(seen.decisions, []);
  assert.deepEqual(seen.upstream, []);
  assert.deepEqual(JSON.parse(seen.logs[0]), { event: 'photo_signer', status: 503, outcome: 'disabled',
    requested: 0, signed: 0, delivered: 0, dbReads: 0, storageCalls: 0 });
});

async function assertTrialRefused(response, seen, outcome) {
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { error: 'photos_unavailable' });
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
  const event = JSON.parse(seen.logs.at(-1));
  assert.equal(event.outcome, outcome);
  assert.equal(event.delivered, 0);
}

test('requires a canonical three-minute UTC window before reading quota or the signing key', async () => {
  const invalid = [
    [undefined, trialEnd], [trialStart, undefined],
    [trialStart, '2030-01-02T03:07:00+00:00'],
    [trialStart, '2030-01-02T03:07:00.000Z'],
    ['2030-02-30T03:04:00Z', '2030-02-30T03:07:00Z'],
    [trialStart, '2030-01-02T03:06:59Z'], [trialStart, '2030-01-02T03:07:01Z'],
    [trialStart, trialStart], [trialEnd, trialStart]
  ];
  for (const [start, end] of invalid) {
    const { env, seen, worker } = fixture();
    const reads = [];
    const config = new Proxy({ ...env, PHOTO_SIGNING_TRIAL_START_UTC: start, PHOTO_SIGNING_TRIAL_END_UTC: end }, {
      get(target, name) { reads.push(name); return target[name]; }
    });
    await assertTrialRefused(await worker(request(), config), seen, 'trial_invalid');
    assert.ok(!reads.includes('PHOTO_QUOTA') && !reads.includes('PHOTO_SUPABASE_KEY'));
    assert.deepEqual(seen.decisions, []);
    assert.deepEqual(seen.upstream, []);
  }
});

test('admits requests from the UTC start until the millisecond before the end', async () => {
  for (const [time, result] of [[startTime - 1, 'trial_pending'], [startTime, 'allowed'],
    [endTime - 1, 'allowed'], [endTime, 'trial_expired'], [endTime + 1, 'trial_expired']]) {
    const { env, seen, worker } = fixture(undefined, { now: () => time });
    const reads = [];
    const config = new Proxy(env, { get(target, name) { reads.push(name); return target[name]; } });
    const response = await worker(request(), config);
    if (result === 'allowed') {
      assert.equal(response.status, 200);
      assert.equal((await response.json()).photos.length, 1);
      assert.deepEqual(seen.decisions, [{ images: 1 }]);
    } else {
      await assertTrialRefused(response, seen, result);
      assert.ok(!reads.includes('PHOTO_QUOTA') && !reads.includes('PHOTO_SUPABASE_KEY'));
      assert.deepEqual(seen.decisions, []);
      assert.deepEqual(seen.upstream, []);
    }
  }
});

test('a request body finishing at the deadline never enters global quota admission', async () => {
  let time = endTime - 1000;
  const { env, seen, worker } = fixture(undefined, { now: () => time });
  const body = new ReadableStream({ pull(controller) {
    time = endTime;
    controller.enqueue(new TextEncoder().encode(JSON.stringify({ listingIds: [id] })));
    controller.close();
  } }, { highWaterMark: 0 });
  const req = new Request(signer + route, { method: 'POST', duplex: 'half', body,
    headers: { Origin: site, 'Content-Type': 'application/json' } });
  assert.equal(time, endTime - 1000);
  await assertTrialRefused(await worker(req, env), seen, 'trial_expired');
  assert.deepEqual(seen.decisions, []);
  assert.deepEqual(seen.upstream, []);
});

test('in-flight budget, lookup, signing and publication recheck cannot deliver after expiration', async t => {
  const lookup = '/rest/v1/rpc/oneoftwo_published_listing_photo_paths';
  const signing = '/storage/v1/object/sign/listing-images';
  const stages = [['quota', []], ['lookup', [lookup]], ['signing', [lookup, signing]],
    ['publication recheck', [lookup, signing, lookup]]];
  for (const [stage, completed] of stages) await t.test(stage, async () => {
    let time = endTime - 1000;
    const { env, seen, worker } = fixture(() => {
      if (stage === 'quota') time = endTime;
      return Response.json({ allowed: true });
    }, { now: () => time, receive(response, position) {
      if (position === completed.length) {
        // The fetch returned its headers, but decoding the body finishes at the deadline.
        const json = response.json.bind(response);
        response.json = async () => {
          const contents = await json();
          time = endTime;
          return contents;
        };
      }
      return response;
    } });
    await assertTrialRefused(await worker(request(), env), seen, 'trial_expired');
    assert.deepEqual(seen.decisions, [{ images: 1 }]);
    assert.deepEqual(seen.upstream, completed);
  });
});

test('reserves the same global budget with or without synthetic ingress metadata', async () => {
  const { env, seen, worker } = fixture();
  assert.equal((await worker(request(), env)).status, 200);
  const headers = { 'CF-Connecting-IP': network, 'CF-Worker': 'fixture.invalid', 'X-Client-Info': 'fixture' };
  assert.equal((await worker(request({ headers }), env)).status, 200);
  assert.deepEqual(seen.decisions, [{ images: 1 }, { images: 1 }]);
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
  const response = await worker(request({ headers: { Authorization: 'Bearer fixture-access-token',
    'CF-Connecting-IP': network } }), env);
  assert.equal(response.status, 200);
  assert.equal((await response.json()).photos.length, 1);
  assert.deepEqual(JSON.parse(seen.logs[0]), { event: 'photo_signer', status: 200, outcome: 'signed',
    requested: 1, signed: 1, delivered: 1, dbReads: 2, storageCalls: 1 });
  for (const privateValue of [publicKey, network, id, photo, 'fixture-url-token', 'fixture-access-token']) {
    assert.equal(seen.logs.some(log => log.includes(privateValue)), false);
  }
});
