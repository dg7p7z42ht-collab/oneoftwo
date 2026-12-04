const uuid = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const idPattern = new RegExp('^' + uuid + '$');
const pathPattern = new RegExp('^photos/' + uuid + '[.](jpg|png|webp)$');
const maxBytes = 10 * 1024 * 1024;
const mimeTypes = { jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp' };
const invalidCodes = new Set(['invalid_photo', 'photo_dimensions', 'photo_format_mismatch']);

class UploadRejection extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
  }
}

async function boundedBytes(stream, limit, timeout) {
  if (!stream) throw new UploadRejection(422, 'invalid_photo');
  const reader = stream.getReader();
  const chunks = [];
  let length = 0;
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    void reader.cancel().catch(() => {});
  }, timeout);
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (timedOut) throw new UploadRejection(408, 'photo_timeout');
      if (done) break;
      length += value.length;
      if (length > limit) {
        void reader.cancel().catch(() => {});
        throw new UploadRejection(413, 'photo_too_large');
      }
      chunks.push(value);
    }
  } finally {
    clearTimeout(timer);
    reader.releaseLock();
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return bytes;
}

async function digest(bytes) {
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)),
    byte => byte.toString(16).padStart(2, '0')).join('');
}

export function createUploadHandler({ projectUrl, storageKey, allowedOrigins, validatePhoto, fetchImpl = fetch }) {
  const origin = new URL(projectUrl).origin;
  if (!/^https:\/\/[a-z0-9]{20}\.supabase\.co$/.test(origin) || !storageKey || typeof validatePhoto !== 'function') {
    throw new Error('Listing photo upload service is missing its server configuration.');
  }
  const origins = new Set(allowedOrigins.split(',').map(value => value.trim()).filter(Boolean));
  const serverHeaders = { apikey: storageKey };
  if (!storageKey.startsWith('sb_secret_')) serverHeaders.Authorization = 'Bearer ' + storageKey;
  const backend = (route, options) => fetchImpl(new URL(route, origin), {
    ...options, redirect: 'error', signal: AbortSignal.timeout(12000)
  });
  const rpc = (name, body) => backend('/rest/v1/rpc/' + name, {
    method: 'POST', headers: { ...serverHeaders, 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  });
  let decoding = false;

  async function ticket(path, owner) {
    const response = await rpc('oneoftwo_listing_upload_ticket', { upload_path: path, upload_owner: owner });
    if (!response.ok) throw new UploadRejection(503, 'photo_unavailable');
    const rows = await response.json();
    if (!Array.isArray(rows) || rows.length > 1) throw new UploadRejection(503, 'photo_unavailable');
    if (!rows.length) throw new UploadRejection(403, 'photo_not_allowed');
    const row = rows[0];
    if (row.object_id === null && row.object_version === null && row.verified_sha256 === null) return row;
    if (typeof row.object_id !== 'string' || !idPattern.test(row.object_id) ||
      typeof row.object_version !== 'string' || !row.object_version.length ||
      (row.verified_sha256 !== null && !/^[0-9a-f]{64}$/.test(row.verified_sha256))) {
      throw new UploadRejection(503, 'photo_unavailable');
    }
    return row;
  }

  async function validateAndSave(request, mime, path, owner, initial) {
    const bytes = await boundedBytes(request.body, maxBytes, 12000);
    if (bytes.length === 0) throw new UploadRejection(422, 'invalid_photo');
    const hash = await digest(bytes);
    if (initial.verified_sha256 !== null) {
      if (initial.verified_sha256 !== hash) throw new UploadRejection(409, 'photo_conflict');
      return;
    }
    try {
      await validatePhoto(bytes, path.split('.').at(-1), mime);
    } catch (error) {
      if (error?.code === 'photo_too_large') throw new UploadRejection(413, 'photo_too_large');
      if (invalidCodes.has(error?.code)) throw new UploadRejection(422, error.code);
      throw error;
    }

    if (initial.object_id === null) {
      const upload = await backend('/storage/v1/object/listing-images/' + path, {
        method: 'POST',
        headers: { ...serverHeaders, 'Content-Type': mime, 'x-upsert': 'false' },
        body: bytes
      });
      if (![200, 201, 400, 409].includes(upload.status)) throw new UploadRejection(503, 'photo_unavailable');
      if ([400, 409].includes(upload.status)) {
        const detail = await upload.json().catch(() => ({}));
        if (!/already.exists|duplicate|ResourceAlreadyExists/i.test([detail.code, detail.error, detail.message].join(' '))) {
          throw new UploadRejection(503, 'photo_unavailable');
        }
      } else await upload.body?.cancel();
    }
    // Sample the Storage identity before rereading it, then bind approval to that
    // exact id/version. An upload with a lost response can be finalized safely.
    const current = await ticket(path, owner);
    if (current.verified_sha256 !== null) {
      if (current.verified_sha256 !== hash) throw new UploadRejection(409, 'photo_conflict');
      return;
    }
    if (!current.object_id) throw new UploadRejection(503, 'photo_unavailable');
    const download = await backend('/storage/v1/object/authenticated/listing-images/' + path + '?verification=' + crypto.randomUUID(), {
      headers: { ...serverHeaders, 'Accept-Encoding': 'identity', 'Cache-Control': 'no-cache' }
    });
    if (!download.ok || download.headers.get('content-type') !== mime ||
      ![null, 'identity'].includes(download.headers.get('content-encoding'))) {
      await download.body?.cancel();
      throw new UploadRejection(409, 'photo_conflict');
    }
    const stored = await boundedBytes(download.body, bytes.length, 12000);
    if (stored.length !== bytes.length || await digest(stored) !== hash) {
      throw new UploadRejection(409, 'photo_conflict');
    }
    const verified = await rpc('oneoftwo_complete_listing_upload', {
      upload_path: path,
      upload_owner: owner,
      upload_object_id: current.object_id,
      upload_object_version: current.object_version,
      upload_sha256: hash,
      upload_bytes: bytes.length,
      upload_mime: mime
    });
    if (!verified.ok) throw new UploadRejection(503, 'photo_unavailable');
    if (await verified.json() !== true) throw new UploadRejection(409, 'photo_conflict');
  }

  return async request => {
    const caller = request.headers.get('origin');
    const headers = { 'Cache-Control': 'private, no-store', Vary: 'Origin' };
    const reply = (status, error) => Response.json(error ? { error } : { verified: true }, { status, headers });
    if (caller && !origins.has(caller)) return reply(403, 'origin_not_allowed');
    if (caller) headers['Access-Control-Allow-Origin'] = caller;
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: {
      ...headers, 'Access-Control-Allow-Methods': 'POST, OPTIONS',
      'Access-Control-Allow-Headers': 'authorization, apikey, content-type, x-client-info, x-oneoftwo-photo-path'
    } });
    if (request.method !== 'POST') return reply(405, 'method_not_allowed');

    const authorization = request.headers.get('authorization');
    if (!authorization || authorization.length > 8192 ||
      !/^Bearer [A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(authorization)) {
      return reply(401, 'photo_sign_in_required');
    }
    const path = request.headers.get('x-oneoftwo-photo-path') ?? '';
    const mime = request.headers.get('content-type');
    if (!pathPattern.test(path) || mimeTypes[path.split('.').at(-1)] !== mime ||
      ![null, 'identity'].includes(request.headers.get('content-encoding'))) return reply(422, 'photo_format_mismatch');
    const declared = request.headers.get('content-length');
    if (declared !== null && (!/^[0-9]+$/.test(declared) || Number(declared) > maxBytes)) return reply(413, 'photo_too_large');

    try {
      const user = await backend('/auth/v1/user', { headers: { apikey: storageKey, Authorization: authorization } });
      if ([401, 403].includes(user.status)) return reply(401, 'photo_sign_in_required');
      if (!user.ok) return reply(503, 'photo_unavailable');
      const identity = await user.json();
      if (identity?.role !== 'authenticated' || !idPattern.test(identity.id ?? '') || identity.is_anonymous === true) {
        return reply(401, 'photo_sign_in_required');
      }
      const initial = await ticket(path, identity.id);
      if (decoding) return reply(503, 'photo_busy');
      decoding = true;
      try {
        await validateAndSave(request, mime, path, identity.id, initial);
        return reply(200);
      } finally {
        decoding = false;
      }
    } catch (error) {
      return error instanceof UploadRejection ? reply(error.status, error.message) : reply(503, 'photo_unavailable');
    }
  };
}
