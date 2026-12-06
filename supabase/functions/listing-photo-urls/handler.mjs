const uuid = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const listingId = new RegExp(`^${uuid}$`);
const opaquePath = new RegExp(`^photos/${uuid}\\.(jpg|png|webp)$`);
const allowedIdCount = 50;
const maxRequestBytes = 4096;
const signatureSeconds = 120;

async function readIds(request, timeout) {
  const contentType = request.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
  const encoding = request.headers.get('content-encoding');
  const length = request.headers.get('content-length');
  if (contentType !== 'application/json' || !request.body || (encoding && encoding !== 'identity') ||
    (length !== null && (!/^\d+$/.test(length) || Number(length) > maxRequestBytes))) return null;
  const reader = request.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    void reader.cancel().catch(() => {});
  }, timeout);
  let bytes = 0;
  let text = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxRequestBytes) {
        void reader.cancel().catch(() => {});
        return null;
      }
      text += decoder.decode(value, { stream: true });
    }
    if (timedOut) return null;
    const body = JSON.parse(text + decoder.decode());
    const ids = body?.listingIds;
    if (!Array.isArray(ids) || Object.keys(body).length !== 1 || !ids.length || ids.length > allowedIdCount ||
      ids.some(id => typeof id !== 'string' || !listingId.test(id))) return null;
    return [...new Set(ids)];
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    reader.releaseLock();
  }
}

// Use the protected Worker as the public entry point. Local rehearsals may call this core directly.
export function createHandler({ projectUrl, storageKey, allowedOrigins, fetchImpl = fetch, admit,
  observe = () => {}, remainingTime = () => Infinity }) {
  const origin = new URL(projectUrl).origin;
  if (!/^https:\/\/[a-z0-9]{20}\.supabase\.co$/.test(origin) || !storageKey) {
    throw new Error('Listing photo service is missing its server configuration.');
  }
  const origins = new Set(allowedOrigins.split(',').map(value => value.trim()).filter(Boolean));
  const backendHeaders = { apikey: storageKey, 'Content-Type': 'application/json' };
  if (!storageKey.startsWith('sb_secret_')) backendHeaders.Authorization = `Bearer ${storageKey}`;

  return async request => {
    const caller = request.headers.get('origin');
    const counts = { requested: 0, signed: 0, delivered: 0, dbReads: 0, storageCalls: 0 };
    const headers = { 'Cache-Control': 'private, no-store', Vary: 'Origin' };
    function finish(status, outcome, body, extraHeaders = {}) {
      try { observe({ status, outcome, ...counts }); } catch { /* Telemetry cannot alter authorization. */ }
      const options = { status, headers: { ...headers, ...extraHeaders } };
      return body === null ? new Response(null, options) : Response.json(body, options);
    }
    const unavailable = () => finish(503, 'upstream_unavailable', { error: 'photos_unavailable' });
    const expired = () => finish(503, 'trial_expired', { error: 'photos_unavailable' });
    const hasTime = () => remainingTime() > 0;
    function upstreamSignal() {
      const timeout = Math.min(8000, remainingTime());
      if (!(timeout > 0)) throw new Error('Photo signing trial expired.');
      return AbortSignal.timeout(timeout);
    }
    if (caller && !origins.has(caller)) return finish(403, 'origin_denied', { error: 'origin_not_allowed' });
    if (caller) headers['Access-Control-Allow-Origin'] = caller;
    if (!hasTime()) return expired();
    if (request.method === 'OPTIONS') {
      return finish(204, 'preflight', null, {
        'Access-Control-Allow-Methods': 'POST, OPTIONS',
        'Access-Control-Allow-Headers': 'authorization, apikey, content-type, x-client-info'
      });
    }
    if (request.method !== 'POST') return finish(405, 'method_denied', { error: 'method_not_allowed' });
    const ids = await readIds(request, Math.min(3000, remainingTime()));
    if (!hasTime()) return expired();
    if (!ids) return finish(400, 'invalid_request', { error: 'invalid_listing_ids' });
    counts.requested = ids.length;

    try {
      if (admit) {
        const decision = await admit(request, ids.length);
        if (!hasTime()) return expired();
        if (decision?.allowed !== true || Object.keys(decision).length !== 1) {
          if (decision?.allowed === false && decision.scope === 'global' && Object.keys(decision).length === 3 &&
            Number.isSafeInteger(decision.retryAfter) && decision.retryAfter >= 1) {
            return finish(429, 'quota_global', { error: 'rate_limited' }, {
              'Retry-After': String(decision.retryAfter), 'Access-Control-Expose-Headers': 'Retry-After'
            });
          }
          return finish(503, 'quota_unavailable', { error: 'photos_unavailable' });
        }
      }

      async function visiblePaths(listingIds) {
        const signal = upstreamSignal();
        counts.dbReads++;
        const query = await fetchImpl(new URL('/rest/v1/rpc/oneoftwo_published_listing_photo_paths', origin), {
          method: 'POST', redirect: 'manual', signal,
          headers: backendHeaders, body: JSON.stringify({ listing_ids: listingIds })
        });
        if (!hasTime() || !query.ok) throw new Error('Public photo lookup unavailable.');
        const rows = await query.json();
        if (!Array.isArray(rows) || rows.length > listingIds.length) throw new Error('Invalid public photo lookup.');
        const requested = new Set(listingIds);
        return rows.filter(row => row && Object.keys(row).length === 2 && requested.has(row.id) &&
          typeof row.image_path === 'string' && opaquePath.test(row.image_path));
      }
      const visible = await visiblePaths(ids);
      if (!hasTime()) return expired();
      const paths = new Set(visible.map(row => row.image_path));
      if (!paths.size) return finish(200, 'no_public_photos', { photos: [] });

      const signal = upstreamSignal();
      counts.storageCalls++;
      const signed = await fetchImpl(new URL('/storage/v1/object/sign/listing-images', origin), {
        method: 'POST', redirect: 'manual', signal,
        headers: backendHeaders,
        body: JSON.stringify({ paths: [...paths], expiresIn: signatureSeconds })
      });
      if (!hasTime()) return expired();
      if (!signed.ok) return unavailable();
      const entries = await signed.json();
      if (!hasTime()) return expired();
      if (!Array.isArray(entries) || entries.length > paths.size) return unavailable();
      const urls = new Map();
      for (const entry of entries) {
        if (!entry || entry.error || !paths.has(entry.path) || typeof entry.signedURL !== 'string' ||
          !entry.signedURL.startsWith('/object/sign/listing-images/')) continue;
        const url = new URL(`/storage/v1${entry.signedURL}`, origin);
        if (url.origin === origin && url.pathname === `/storage/v1/object/sign/listing-images/${entry.path}` &&
          !url.hash && url.searchParams.size === 1 && url.searchParams.get('token')) urls.set(entry.path, url.href);
      }
      counts.signed = urls.size;
      const candidates = visible.filter(row => urls.has(row.image_path));
      if (!candidates.length) return finish(200, 'no_public_photos', { photos: [] });
      // Discard signatures when a listing was unpublished or its photo changed during the Storage call.
      const current = new Map((await visiblePaths([...new Set(candidates.map(row => row.id))]))
        .map(row => [row.id, row.image_path]));
      const photos = candidates.filter(row => current.get(row.id) === row.image_path).map(row => ({
        id: row.id, url: urls.get(row.image_path)
      }));
      if (!hasTime()) return expired();
      counts.delivered = photos.length;
      return finish(200, photos.length ? 'signed' : 'publication_changed', { photos });
    } catch {
      return hasTime() ? unavailable() : expired();
    }
  };
}
