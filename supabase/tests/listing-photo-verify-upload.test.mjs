import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createUploadHandler } from '../functions/listing-photo-verify-upload/handler.mjs';

const root = 'https://abcdefghijklmnopqrst.supabase.co';
const allowedOrigin = 'http://localhost:8080';
const owner = '00000000-0000-4000-8000-000000000001';
const objectId = '00000000-0000-4000-8000-000000000002';
const path = 'photos/00000000-0000-4000-8000-000000000003.png';
const file = Uint8Array.from([1, 2, 3]);
const sha = bytes => createHash('sha256').update(bytes).digest('hex');

function fixture({ validation, auth = true, reservation = true, firstUploadLost = false, changeVersion = false } = {}) {
  let object = null;
  let verified = null;
  const calls = [];
  const fetchImpl = async (url, opts) => {
    assert.equal(url.origin, root);
    calls.push(url.pathname);
    if (url.pathname === '/auth/v1/user') {
      assert.equal(opts.headers.Authorization, 'Bearer local.test.token');
      return Response.json({ id: owner, role: 'authenticated' }, { status: auth ? 200 : 401 });
    }
    if (url.pathname.endsWith('/oneoftwo_listing_upload_ticket')) {
      assert.deepEqual(JSON.parse(opts.body), { upload_path: path, upload_owner: owner });
      return Response.json(reservation ? [{
        object_id: object ? objectId : null, object_version: object ? 'stored-v1' : null,
        verified_sha256: verified
      }] : []);
    }
    if (url.pathname === '/storage/v1/object/listing-images/' + path) {
      assert.equal(opts.headers['x-upsert'], 'false');
      assert.equal(opts.headers['Content-Type'], 'image/png');
      assert.equal(object, null);
      object = Uint8Array.from(opts.body);
      if (firstUploadLost) throw new Error('test interrupted the transport');
      return Response.json({}, { status: 201 });
    }
    if (url.pathname === '/storage/v1/object/authenticated/listing-images/' + path) {
      return new Response(object, { headers: { 'Content-Type': 'image/png' } });
    }
    if (url.pathname.endsWith('/oneoftwo_complete_listing_upload')) {
      assert.deepEqual(JSON.parse(opts.body), {
        upload_path: path, upload_owner: owner, upload_object_id: objectId, upload_object_version: 'stored-v1',
        upload_sha256: sha(object), upload_bytes: object.length, upload_mime: 'image/png'
      });
      if (changeVersion) return Response.json(false);
      verified = sha(object);
      return Response.json(true);
    }
    throw new Error('unexpected backend route');
  };
  const handle = createUploadHandler({
    projectUrl: root, storageKey: 'sb_secret_local_fixture', allowedOrigins: allowedOrigin, fetchImpl,
    validatePhoto: validation ?? (async (input, ext, mime) => {
      assert.deepEqual(input, file);
      assert.equal(ext, 'png');
      assert.equal(mime, 'image/png');
    })
  });
  const request = (bytes = file, headers = {}) => handle(new Request(root, {
    method: 'POST', body: bytes, headers: {
      Authorization: 'Bearer local.test.token', Origin: allowedOrigin, 'Content-Type': 'image/png',
      'x-oneoftwo-photo-path': path, ...headers
    }
  }));
  return { request, calls };
}

test('accepts a decoded upload once, binds its Storage identity and treats identical retry as success', async () => {
  const f = fixture();
  assert.deepEqual(await (await f.request()).json(), { verified: true });
  assert.deepEqual(await (await f.request()).json(), { verified: true });
  assert.equal(f.calls.filter(route => route === '/storage/v1/object/listing-images/' + path).length, 1);
  assert.equal((await f.request(Uint8Array.from([4, 5, 6]))).status, 409);
});

test('retries a lost upload response by rereading the existing bytes without an upsert', async () => {
  const f = fixture({ firstUploadLost: true });
  assert.equal((await f.request()).status, 503);
  assert.deepEqual(await (await f.request()).json(), { verified: true });
  assert.equal(f.calls.filter(route => route === '/storage/v1/object/listing-images/' + path).length, 1);
});

test('rejects invalid decoded bytes before any Storage request', async () => {
  const f = fixture({ validation: async () => { throw Object.assign(new Error(), { code: 'invalid_photo' }); } });
  const response = await f.request();
  assert.equal(response.status, 422);
  assert.deepEqual(await response.json(), { error: 'invalid_photo' });
  assert.equal(f.calls.some(route => route.startsWith('/storage/')), false);
});

test('checks session, ownership, MIME and declared size before any object upload', async () => {
  for (const [options, headers, status] of [
    [{ auth: false }, {}, 401],
    [{ reservation: false }, {}, 403],
    [{}, { 'Content-Type': 'image/jpeg' }, 422],
    [{}, { 'Content-Length': String(10 * 1024 * 1024 + 1) }, 413]
  ]) {
    const f = fixture(options);
    assert.equal((await f.request(file, headers)).status, status);
    assert.equal(f.calls.some(route => route.startsWith('/storage/')), false);
  }
});

test('does not confirm a file version rejected by the database while finalizing', async () => {
  const response = await fixture({ changeVersion: true }).request();
  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), { error: 'photo_conflict' });
});
