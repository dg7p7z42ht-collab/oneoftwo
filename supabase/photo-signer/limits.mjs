const minute = 60_000;
const day = 86_400_000;
const clientLimit = { requests: 12, images: 120 };
const globalLimit = { requests: 120, images: 1200 };
const dailyLimit = { requests: 1000, images: 5000 };

function minuteBudget(row, limit, now, images) {
  // One token is `minute` units. Integer refill avoids rounding drift on repeated requests.
  const elapsed = Math.min(minute, Math.max(0, now - (row?.updated_at ?? now)));
  const requests = Math.min(limit.requests * minute,
    (row?.request_units ?? limit.requests * minute) + elapsed * limit.requests) - minute;
  const photoUnits = Math.min(limit.images * minute,
    (row?.photo_units ?? limit.images * minute) + elapsed * limit.images) - images * minute;
  return {
    requests,
    photoUnits,
    wait: Math.max(0, Math.ceil(-requests / limit.requests), Math.ceil(-photoUnits / limit.images))
  };
}

export class PhotoQuota {
  constructor(ctx) {
    this.storage = ctx.storage;
    this.sql = this.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS global_quota (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1), updated_at INTEGER NOT NULL,
      request_units INTEGER NOT NULL, photo_units INTEGER NOT NULL,
      utc_day INTEGER NOT NULL, daily_requests INTEGER NOT NULL, daily_photos INTEGER NOT NULL
    )`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS client_quota (
      client TEXT PRIMARY KEY NOT NULL, expires_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      request_units INTEGER NOT NULL, photo_units INTEGER NOT NULL
    )`);
    this.sql.exec('CREATE INDEX IF NOT EXISTS client_quota_expiry ON client_quota(expires_at)');
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (request.method !== 'POST' || url.pathname !== '/reserve' || url.search) return new Response(null, { status: 404 });
    const data = await request.json().catch(() => null);
    if (!data || typeof data.client !== 'string' || data.client.length !== 64 || !/^[0-9a-f]+$/.test(data.client) ||
      !Number.isInteger(data.images) || data.images < 1 || data.images > 50 || Object.keys(data).length !== 2) {
      return Response.json({ error: 'invalid_reservation' }, { status: 400 });
    }

    const result = this.storage.transactionSync(() => this.reserve(data.client, data.images));
    return Response.json(result);
  }

  reserve(client, images) {
    const [global] = this.sql.exec('SELECT * FROM global_quota WHERE singleton = 1');
    const wallClock = Date.now();
    const now = Math.max(wallClock, global?.updated_at ?? wallClock);
    const utcDay = Math.floor(now / day);
    const requestsToday = global?.utc_day === utcDay ? global.daily_requests : 0;
    const photosToday = global?.utc_day === utcDay ? global.daily_photos : 0;
    const denied = (scope, wait) => ({
      allowed: false, scope, retryAfter: Math.max(1, Math.ceil((wait + now - wallClock) / 1000))
    });

    const service = minuteBudget(global, globalLimit, now, images);
    const dailyWait = requestsToday >= dailyLimit.requests || photosToday + images > dailyLimit.images
      ? (utcDay + 1) * day - now : 0;
    if (service.wait || dailyWait) return denied('global', Math.max(service.wait, dailyWait));

    const [previous] = this.sql.exec('SELECT * FROM client_quota WHERE client = ?', client);
    const caller = minuteBudget(previous, clientLimit, now, images);
    if (caller.wait) return denied('client', caller.wait);

    this.sql.exec('DELETE FROM client_quota WHERE expires_at <= ?', now);
    this.sql.exec(`INSERT OR REPLACE INTO global_quota
      (singleton, updated_at, request_units, photo_units, utc_day, daily_requests, daily_photos)
      VALUES (1, ?, ?, ?, ?, ?, ?)`, now, service.requests, service.photoUnits, utcDay, requestsToday + 1, photosToday + images);
    this.sql.exec(`INSERT OR REPLACE INTO client_quota
      (client, expires_at, updated_at, request_units, photo_units) VALUES (?, ?, ?, ?, ?)`,
    client, now + minute, now, caller.requests, caller.photoUnits);
    return { allowed: true };
  }
}
