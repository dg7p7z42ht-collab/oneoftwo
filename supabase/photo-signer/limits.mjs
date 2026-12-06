const minute = 60_000;
const day = 86_400_000;
const globalLimit = { requests: 120, images: 1200 };
const dailyLimit = { requests: 1000, images: 5000 };

function minuteBudget(row, now, images) {
  // One token is `minute` units. Integer refill avoids rounding drift on repeated requests.
  const elapsed = Math.min(minute, Math.max(0, now - (row?.updated_at ?? now)));
  const requests = Math.min(globalLimit.requests * minute,
    (row?.request_units ?? globalLimit.requests * minute) + elapsed * globalLimit.requests) - minute;
  const photoUnits = Math.min(globalLimit.images * minute,
    (row?.photo_units ?? globalLimit.images * minute) + elapsed * globalLimit.images) - images * minute;
  return {
    requests,
    photoUnits,
    wait: Math.max(0, Math.ceil(-requests / globalLimit.requests), Math.ceil(-photoUnits / globalLimit.images))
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
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (request.method !== 'POST' || url.pathname !== '/reserve' || url.search) return new Response(null, { status: 404 });
    const data = await request.json().catch(() => null);
    if (!Number.isInteger(data?.images) || data.images < 1 || data.images > 50 || Object.keys(data).length !== 1) {
      return Response.json({ error: 'invalid_reservation' }, { status: 400 });
    }

    const result = this.storage.transactionSync(() => this.reserve(data.images));
    return Response.json(result);
  }

  reserve(images) {
    const [global] = this.sql.exec('SELECT * FROM global_quota WHERE singleton = 1');
    const wallClock = Date.now();
    const now = Math.max(wallClock, global?.updated_at ?? wallClock);
    const utcDay = Math.floor(now / day);
    const requestsToday = global?.utc_day === utcDay ? global.daily_requests : 0;
    const photosToday = global?.utc_day === utcDay ? global.daily_photos : 0;
    const service = minuteBudget(global, now, images);
    const dailyWait = requestsToday >= dailyLimit.requests || photosToday + images > dailyLimit.images
      ? (utcDay + 1) * day - now : 0;
    if (service.wait || dailyWait) {
      const wait = Math.max(service.wait, dailyWait);
      return { allowed: false, scope: 'global', retryAfter: Math.max(1, Math.ceil((wait + now - wallClock) / 1000)) };
    }

    this.sql.exec(`INSERT OR REPLACE INTO global_quota
      (singleton, updated_at, request_units, photo_units, utc_day, daily_requests, daily_photos)
      VALUES (1, ?, ?, ?, ?, ?, ?)`, now, service.requests, service.photoUnits, utcDay, requestsToday + 1, photosToday + images);
    return { allowed: true };
  }
}
