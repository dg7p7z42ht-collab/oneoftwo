import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { PhotoQuota } from '../photo-signer/limits.mjs';

const minute = 60_000;
const day = 86_400_000;
const baseTime = Date.UTC(2026, 0, 1, 8);

function fixture(t, seed = () => {}) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  seed(db);
  let time = baseTime;
  let failWrite = false;
  t.mock.method(Date, 'now', () => time);
  const storage = {
    sql: {
      exec(query, ...values) {
        const statement = db.prepare(query);
        if (statement.columns().length) return statement.all(...values);
        statement.run(...values);
        return [];
      }
    },
    transactionSync(action) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const result = action();
        if (failWrite) throw new Error('test write failure');
        db.exec('COMMIT');
        return result;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    }
  };
  let quota = new PhotoQuota({ storage });
  const send = (payload, path = '/reserve', method = 'POST') => quota.fetch(new Request(`https://quota.internal${path}`, {
    method,
    body: method === 'POST' ? JSON.stringify(payload) : undefined
  }));
  return {
    db,
    send,
    reserve: async images => {
      const response = await send({ images });
      assert.equal(response.status, 200);
      return response.json();
    },
    state: () => db.prepare('SELECT * FROM global_quota WHERE singleton = 1').get(),
    move: milliseconds => { time += milliseconds; },
    restart: () => { quota = new PhotoQuota({ storage }); },
    injectFailure: value => { failWrite = value; }
  };
}

test('rejects invalid reservation input without recording state', async t => {
  const { db, send, state } = fixture(t);
  for (const payload of [null, [], 1, {}, { images: 0 }, { images: 51 }, { images: 1.5 },
    { images: '2' }, { images: 1, now: 1 }, { images: 1, client: 'a'.repeat(64) }]) {
    assert.equal((await send(payload)).status, 400);
  }
  assert.equal((await send({ images: 1 }, '/reserve?bucket=other')).status, 404);
  assert.equal((await send(null, '/reserve', 'GET')).status, 404);
  assert.equal(state(), undefined);
  assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE name = 'client_quota'").get(), undefined);
});

test('serializes competing reservations and keeps the request counter on restart', async t => {
  const { reserve, state, move, restart } = fixture(t);
  const results = await Promise.all(Array.from({ length: 180 }, () => reserve(1)));
  assert.equal(results.filter(result => result.allowed).length, 120);
  assert.ok(results.filter(result => !result.allowed).every(result => result.scope === 'global' && result.retryAfter === 1));
  assert.equal(state().daily_requests, 120);
  assert.equal(state().daily_photos, 120);
  const full = state();
  restart();
  move(499);
  assert.deepEqual(await reserve(1), { allowed: false, scope: 'global', retryAfter: 1 });
  assert.deepEqual(state(), full);
  move(1);
  assert.deepEqual(await reserve(1), { allowed: true });
});

test('enforces the shared photo ceiling below the request ceiling and spends nothing on denial', async t => {
  const { reserve, state, move } = fixture(t);
  const results = await Promise.all(Array.from({ length: 30 }, () => reserve(50)));
  assert.equal(results.filter(result => result.allowed).length, 24);
  assert.ok(results.filter(result => !result.allowed).every(result => result.scope === 'global' && result.retryAfter === 3));
  assert.equal(state().daily_requests, 24);
  assert.equal(state().daily_photos, 1200);
  const full = state();
  move(49);
  assert.deepEqual(await reserve(1), { allowed: false, scope: 'global', retryAfter: 1 });
  assert.deepEqual(state(), full);
  move(1);
  assert.deepEqual(await reserve(1), { allowed: true });
});

test('daily ceilings are hard after minute refill and reset only at UTC midnight', async t => {
  const { reserve, state, move } = fixture(t);
  for (let batch = 0; batch < 10; batch++) {
    const results = await Promise.all(Array.from({ length: 100 }, () => reserve(1)));
    assert.ok(results.every(result => result.allowed));
    move(minute);
  }
  assert.equal(state().daily_requests, 1000);
  const wait = (16 * 60 - 10) * 60;
  assert.deepEqual(await reserve(1), { allowed: false, scope: 'global', retryAfter: wait });
  move(wait * 1000 - 1);
  assert.deepEqual(await reserve(1), { allowed: false, scope: 'global', retryAfter: 1 });
  move(1);
  for (let batch = 0; batch < 5; batch++) {
    const results = await Promise.all(Array.from({ length: 20 }, () => reserve(50)));
    assert.ok(results.every(result => result.allowed));
    move(minute);
  }
  assert.equal(state().daily_requests, 100);
  assert.equal(state().daily_photos, 5000);
  const full = state();
  assert.equal((await reserve(1)).scope, 'global');
  assert.deepEqual(state(), full);
});

test('rolls back both quota charges when persisting a reservation fails', async t => {
  const { injectFailure, reserve, state } = fixture(t);
  assert.deepEqual(await reserve(10), { allowed: true });
  const before = state();
  injectFailure(true);
  await assert.rejects(reserve(20), /test write failure/);
  assert.deepEqual(state(), before);
  injectFailure(false);
  assert.deepEqual(await reserve(20), { allowed: true });
  assert.equal(state().daily_requests, 2);
  assert.equal(state().daily_photos, 30);
});

test('keeps global usage from the previous version and leaves legacy client rows unchanged', async t => {
  const { db, reserve, state, restart } = fixture(t, database => {
    database.exec(`CREATE TABLE global_quota (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1), updated_at INTEGER NOT NULL,
      request_units INTEGER NOT NULL, photo_units INTEGER NOT NULL,
      utc_day INTEGER NOT NULL, daily_requests INTEGER NOT NULL, daily_photos INTEGER NOT NULL
    );
    CREATE TABLE client_quota (
      client TEXT PRIMARY KEY NOT NULL, expires_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      request_units INTEGER NOT NULL, photo_units INTEGER NOT NULL
    );
    CREATE INDEX client_quota_expiry ON client_quota(expires_at);`);
    database.prepare('INSERT INTO global_quota VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(1, baseTime, 2 * minute, 50 * minute, Math.floor(baseTime / day), 999, 4999);
    database.prepare('INSERT INTO client_quota VALUES (?, ?, ?, ?, ?)')
      .run('a'.repeat(64), baseTime - 1, baseTime - minute, 0, 0);
  });
  const previousClientRows = db.prepare('SELECT * FROM client_quota').all();
  const before = state();
  assert.deepEqual(await reserve(2), { allowed: false, scope: 'global', retryAfter: 16 * 60 * 60 });
  assert.deepEqual(state(), before);
  assert.deepEqual(await reserve(1), { allowed: true });
  assert.equal(state().daily_requests, 1000);
  assert.equal(state().daily_photos, 5000);
  restart();
  assert.deepEqual(await reserve(1), { allowed: false, scope: 'global', retryAfter: 16 * 60 * 60 });
  assert.deepEqual(db.prepare('SELECT * FROM client_quota').all(), previousClientRows);
});

test('a clock reversal cannot refill the minute budget or reset the UTC day', async t => {
  const { reserve, state, move, restart } = fixture(t);
  await Promise.all(Array.from({ length: 120 }, () => reserve(1)));
  const before = state();
  move(-2 * minute);
  restart();
  assert.deepEqual(await reserve(1), { allowed: false, scope: 'global', retryAfter: 121 });
  assert.deepEqual(state(), before);
  move(-8 * 60 * minute);
  assert.equal((await reserve(1)).allowed, false);
  assert.deepEqual(state(), before);
});
