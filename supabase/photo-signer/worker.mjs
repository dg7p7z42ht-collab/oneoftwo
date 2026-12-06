import { createHandler } from '../functions/listing-photo-urls/handler.mjs';

const route = '/listing-photo-urls';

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
    const { SUPABASE_PROJECT_REF: project, PHOTO_SUPABASE_KEY: storageKey, PHOTO_QUOTA: namespace } = env;
    if (!/^[a-z0-9]{20}$/.test(project ?? '') || !/^sb_secret_[a-zA-Z0-9_-]+$/.test(storageKey ?? '') ||
      !namespace || !allowedOrigins.trim()) {
      return refuse(503, 'config_unavailable');
    }

    // Keep a single private Durable Object and the existing object name across versions.
    async function admit(_request, images) {
      try {
        const quota = namespace.get(namespace.idFromName('photo-signing-budget'));
        const response = await quota.fetch('https://quota.internal/reserve', {
          method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ images }), signal: AbortSignal.timeout(2500)
        });
        if (response.status === 200) return await response.json();
      } catch { /* A missing reservation must never reach Supabase. */ }
      return { allowed: false };
    }

    return createHandler({ projectUrl: `https://${project}.supabase.co`, storageKey, allowedOrigins,
      fetchImpl, admit, observe })(request);
  };
}
