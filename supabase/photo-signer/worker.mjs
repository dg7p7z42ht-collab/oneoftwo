import { createHandler } from '../functions/listing-photo-urls/handler.mjs';

const route = '/listing-photo-urls';
const trialDurationMs = 180_000;

function httpsOrigin(value) {
  try { const url = new URL(value); return url.protocol === 'https:' && url.origin === value; }
  catch { return false; }
}

function utcSecond(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(value)) return NaN;
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString().replace('.000Z', 'Z') === value ? timestamp : NaN;
}

export function createWorker({ fetchImpl = fetch, log = console.log, now = Date.now } = {}) {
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

    const starts = utcSecond(env.PHOTO_SIGNING_TRIAL_START_UTC);
    const ends = utcSecond(env.PHOTO_SIGNING_TRIAL_END_UTC);
    if (ends - starts !== trialDurationMs) return refuse(503, 'trial_invalid');
    const currentTime = now();
    if (currentTime < starts) return refuse(503, 'trial_pending');
    if (!(currentTime < ends)) return refuse(503, 'trial_expired');
    const remainingTime = () => ends - now();

    const { SUPABASE_PROJECT_REF: project, PHOTO_SUPABASE_KEY: storageKey, PHOTO_QUOTA: namespace } = env;
    if (!/^[a-z0-9]{20}$/.test(project ?? '') || !/^sb_secret_[a-zA-Z0-9_-]+$/.test(storageKey ?? '') ||
      !namespace || !allowedOrigins.trim()) {
      return refuse(503, 'config_unavailable');
    }

    // Keep a single private Durable Object and the existing object name across versions.
    async function admit(_request, images) {
      try {
        const timeout = Math.min(2500, remainingTime());
        if (!(timeout > 0)) return { allowed: false };
        const quota = namespace.get(namespace.idFromName('photo-signing-budget'));
        const response = await quota.fetch('https://quota.internal/reserve', {
          method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ images }), signal: AbortSignal.timeout(timeout)
        });
        if (remainingTime() > 0 && response.status === 200) return await response.json();
      } catch { /* A missing reservation must never reach Supabase. */ }
      return { allowed: false };
    }

    return createHandler({ projectUrl: `https://${project}.supabase.co`, storageKey, allowedOrigins,
      fetchImpl, admit, observe, remainingTime })(request);
  };
}
