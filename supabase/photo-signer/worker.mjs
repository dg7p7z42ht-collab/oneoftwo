import { createHandler } from '../functions/listing-photo-urls/handler.mjs';

const route = '/listing-photo-urls';
const proxyWorkerAddress = '2a06:98c0:3600:0:0:0:0:103';

function ipv4(address) {
  const octets = address.split('.');
  if (octets.length !== 4 || octets.some(value => !/^(?:0|[1-9]\d{0,2})$/.test(value) || Number(value) > 255)) return null;
  if (Number(octets[0]) === 0 || Number(octets[0]) >= 224) return null;
  return `v4:${octets.join('.')}`;
}

export function trustedClientNetwork(request) {
  if (!request.cf || request.headers.has('cf-worker')) return null;
  const address = request.headers.get('cf-connecting-ip');
  if (!address || address.length > 45 || !/^[0-9a-f:.]+$/i.test(address)) return null;
  if (!address.includes(':')) return ipv4(address);

  let canonical;
  try { canonical = new URL(`http://[${address}]/`).hostname.slice(1, -1); }
  catch { return null; }
  const [left, right] = canonical.split('::');
  const head = left ? left.split(':') : [];
  const tail = right ? right.split(':') : [];
  const groups = right === undefined ? head : [...head, ...Array(8 - head.length - tail.length).fill('0'), ...tail];
  if (groups.join(':') === proxyWorkerAddress) return null;
  if (groups.slice(0, 5).every(value => value === '0') && groups[5] === 'ffff') {
    const bytes = groups.slice(6).flatMap(value => {
      const part = Number.parseInt(value, 16);
      return [part >> 8, part & 255];
    });
    return ipv4(bytes.join('.'));
  }
  if (groups.slice(0, 4).every(value => value === '0')) return null;
  return `v6:${groups.slice(0, 4).join(':')}/64`;
}

async function hashClient(network, key) {
  const secret = Uint8Array.from(atob(key.replaceAll('-', '+').replaceAll('_', '/') + '='), byte => byte.charCodeAt(0));
  const signingKey = await crypto.subtle.importKey('raw', secret, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const digest = await crypto.subtle.sign('HMAC', signingKey, new TextEncoder().encode(network));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

function httpsOrigin(value) {
  try { const url = new URL(value); return url.protocol === 'https:' && url.origin === value; }
  catch { return false; }
}

export function createWorker({ fetchImpl = fetch, log = console.log } = {}) {
  function observe(metrics) {
    try { log(JSON.stringify({ event: 'photo_signer', ...metrics })); } catch { /* Do not affect admission. */ }
  }

  return async function handle(request, env) {
    const url = new URL(request.url);
    const allowedOrigins = typeof env.PHOTO_SITE_ORIGINS === 'string' ? env.PHOTO_SITE_ORIGINS : '';
    function refuse(status, outcome) {
      const headers = { 'Cache-Control': 'private, no-store', Vary: 'Origin' };
      const caller = request.headers.get('origin');
      if (caller && allowedOrigins.split(',').some(origin => origin.trim() === caller)) headers['Access-Control-Allow-Origin'] = caller;
      observe({ status, outcome, requested: 0, signed: 0, delivered: 0, dbReads: 0, storageCalls: 0 });
      return Response.json({ error: status === 404 ? 'not_found' : 'photos_unavailable' }, { status, headers });
    }
    if (!httpsOrigin(env.PHOTO_SIGNER_PUBLIC_ORIGIN) || url.origin !== env.PHOTO_SIGNER_PUBLIC_ORIGIN ||
      url.pathname !== route || url.search || url.hash) return refuse(404, 'route_denied');
    if (env.PHOTO_SIGNING_ENABLED !== 'true') return refuse(503, 'disabled');
    const { SUPABASE_PROJECT_REF: project, PHOTO_SUPABASE_KEY: storageKey, PHOTO_CLIENT_HASH_KEY: hashKey, PHOTO_QUOTA: namespace } = env;
    if (!/^[a-z0-9]{20}$/.test(project ?? '') || !/^sb_secret_[a-zA-Z0-9_-]+$/.test(storageKey ?? '') ||
      !/^[A-Za-z0-9_-]{43}$/.test(hashKey ?? '') || !namespace || !allowedOrigins.trim()) {
      return refuse(503, 'config_unavailable');
    }

    // Only the controlled Cloudflare ingress supplies the client network. The Durable
    // Object is reachable solely through its binding and is shared by every isolate.
    async function admit(incoming, images) {
      const network = trustedClientNetwork(incoming);
      if (!network) return { allowed: false, outcome: 'client_unavailable' };
      try {
        const client = await hashClient(network, hashKey);
        const quota = namespace.get(namespace.idFromName('photo-signing-budget'));
        const response = await quota.fetch('https://quota.internal/reserve', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ client, images }), signal: AbortSignal.timeout(2500)
        });
        if (response.ok) return await response.json();
      } catch { /* A missing reservation must never reach Supabase. */ }
      return { allowed: false };
    }

    return createHandler({ projectUrl: `https://${project}.supabase.co`, storageKey, allowedOrigins,
      fetchImpl, admit, observe })(request);
  };
}
