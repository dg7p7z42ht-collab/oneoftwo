const uuid = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const listingId = new RegExp(`^${uuid}$`);
const opaquePath = new RegExp(`^photos/${uuid}\\.(jpg|png|webp)$`);
const allowedIdCount = 50;
const maxRequestBytes = 4096;

async function readIds(request) {
  if (!request.headers.get('content-type')?.startsWith('application/json') || !request.body) return null;
  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxRequestBytes) {
        await reader.cancel();
        return null;
      }
      text += decoder.decode(value, { stream: true });
    }
    const body = JSON.parse(text + decoder.decode());
    const ids = body?.listingIds;
    if (!Array.isArray(ids) || Object.keys(body).length !== 1 || !ids.length || ids.length > allowedIdCount ||
      ids.some(id => typeof id !== 'string' || !listingId.test(id))) return null;
    return [...new Set(ids)];
  } catch {
    return null;
  } finally {
    reader.releaseLock();
  }
}

export function createHandler({ projectUrl, storageKey, allowedOrigins, fetchImpl = fetch }) {
  const origin = new URL(projectUrl).origin;
  if (!/^https:\/\/[a-z0-9]{20}\.supabase\.co$/.test(origin) || !storageKey) {
    throw new Error('Listing photo service is missing its server configuration.');
  }
  const origins = new Set(allowedOrigins.split(',').map(value => value.trim()).filter(Boolean));
  const backendHeaders = { apikey: storageKey };
  if (!storageKey.startsWith('sb_secret_')) backendHeaders.Authorization = `Bearer ${storageKey}`;

  return async request => {
    const caller = request.headers.get('origin');
    const headers = { 'Cache-Control': 'private, no-store', Vary: 'Origin' };
    function json(status, body) {
      return Response.json(body, { status, headers });
    }
    if (caller && !origins.has(caller)) return json(403, { error: 'origin_not_allowed' });
    if (caller) headers['Access-Control-Allow-Origin'] = caller;
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: {
        ...headers, 'Access-Control-Allow-Methods': 'POST, OPTIONS',
        'Access-Control-Allow-Headers': 'authorization, apikey, content-type, x-client-info'
      } });
    }
    if (request.method !== 'POST') return json(405, { error: 'method_not_allowed' });
    const ids = await readIds(request);
    if (!ids) return json(400, { error: 'invalid_listing_ids' });

    try {
      const listingsUrl = new URL('/rest/v1/listings', origin);
      listingsUrl.searchParams.set('select', 'id,image_path,publication_status');
      listingsUrl.searchParams.set('publication_status', 'eq.published');
      listingsUrl.searchParams.set('id', `in.(${ids.join(',')})`);
      const authOptions = { headers: backendHeaders, redirect: 'error', signal: AbortSignal.timeout(8000) };
      const query = await fetchImpl(listingsUrl, authOptions);
      if (!query.ok) return json(503, { error: 'photos_unavailable' });
      const rows = await query.json();
      if (!Array.isArray(rows)) return json(503, { error: 'photos_unavailable' });
      const requested = new Set(ids);
      const visible = rows.filter(row => row && requested.has(row.id) && row.publication_status === 'published' &&
        typeof row.image_path === 'string' && opaquePath.test(row.image_path));
      const paths = new Set(visible.map(row => row.image_path));
      if (!paths.size) return json(200, { photos: [] });

      const signed = await fetchImpl(new URL('/storage/v1/object/sign/listing-images', origin), {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(8000),
        headers: { ...backendHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ paths: [...paths], expiresIn: 300 })
      });
      if (!signed.ok) return json(503, { error: 'photos_unavailable' });
      const entries = await signed.json();
      if (!Array.isArray(entries)) return json(503, { error: 'photos_unavailable' });
      const urls = new Map();
      for (const entry of entries) {
        if (!entry || entry.error || !paths.has(entry.path) || typeof entry.signedURL !== 'string' ||
          !entry.signedURL.startsWith('/object/sign/listing-images/')) continue;
        const url = new URL(`/storage/v1${entry.signedURL}`, origin);
        if (url.origin === origin && url.pathname === `/storage/v1/object/sign/listing-images/${entry.path}` &&
          !url.hash && url.searchParams.size === 1 && url.searchParams.get('token')) urls.set(entry.path, url.href);
      }
      return json(200, { photos: visible.filter(row => urls.has(row.image_path)).map(row => ({
        id: row.id, url: urls.get(row.image_path)
      })) });
    } catch {
      return json(503, { error: 'photos_unavailable' });
    }
  };
}
