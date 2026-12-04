import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { PhotoQuota } from '../photo-signer/limits.mjs';

const minute = 60_000;
const baseTime = Date.UTC(2026, 0, 1, 8);
const client = number => number.toString(16).padStart(64, '0');

function fixture(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  let time = baseTime;
  let failClientWrite = false;
  t.mock.method(Date, 'now', () => time);
  const storage = {
    sql: {
      exec(query, ...values) {
        if (failClientWrite && query.startsWith('INSERT OR REPLACE INTO client_quota')) throw new Error('test write failure');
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
    reserve: async (id, images) => {
      const response = await send({ client: client(id), images });
      assert.equal(response.status, 200);
      return response.json();
    },
    move: milliseconds => { time += milliseconds; },
    restart: () => { quota = new PhotoQuota({ storage }); },
    injectFailure: value => { failClientWrite = value; }
  };
}

test('rejects invalid reservation input without recording state', async t => {
  const { db, send } = fixture(t);
  for (const payload of [null, { client: 'forged', images: 1 }, { client: client(1), images: 0 },
    { client: client(1), images: 51 }, { client: client(1), images: 1.5 },
    { client: client(1), images: '2' }, { client: client(1), images: 1, now: 1 }]) {
    assert.equal((await send(payload)).status, 400);
  }
  assert.equal((await send({ client: client(1), images: 1 }, '/reserve?bucket=other')).status, 404);
  assert.equal((await send(null, '/reserve', 'GET')).status, 404);
  assert.equal(db.prepare('SELECT count(*) AS total FROM global_quota').get().total, 0);
});

test('charges photos independently and does not spend quota on a denial', async t => {
  const { db, reserve, move } = fixture(t);
  assert.deepEqual(await reserve(1, 50), { allowed: true });
  assert.deepEqual(await reserve(1, 50), { allowed: true });
  assert.deepEqual(await reserve(1, 21), { allowed: false, scope: 'client', retryAfter: 1 });
  assert.equal(db.prepare('SELECT daily_photos FROM global_quota').get().daily_photos, 100);
  move(499);
  assert.equal((await reserve(1, 21)).allowed, false);
  move(1);
  assert.equal((await reserve(1, 21)).allowed, true);
});

test('serializes competing reservations and keeps the counter on instance restart', async t => {
  const { db, reserve, move, restart } = fixture(t);
  const results = await Promise.all(Array.from({ length: 60 }, () => reserve(1, 1)));
  assert.equal(results.filter(result => result.allowed).length, 12);
  assert.ok(results.filter(result => !result.allowed).every(result => result.scope === 'client' && result.retryAfter === 5));
  assert.equal(db.prepare('SELECT daily_requests FROM global_quota').get().daily_requests, 12);
  restart();
  move(4999);
  assert.equal((await reserve(1, 1)).allowed, false);
  move(1);
  assert.equal((await reserve(1, 1)).allowed, true);
});

test('enforces the shared request ceiling for concurrent requests from distinct clients', async t => {
  const { db, reserve } = fixture(t);
  const results = await Promise.all(Array.from({ length: 180 }, (_, i) => reserve(i, 1)));
  assert.equal(results.filter(result => result.allowed).length, 120);
  assert.ok(results.filter(result => !result.allowed).every(result => result.scope === 'global' && result.retryAfter === 1));
  assert.equal(db.prepare('SELECT count(*) AS total FROM client_quota').get().total, 120);
});

test('enforces the shared photo ceiling even below the request ceiling', async t => {
  const { reserve, move } = fixture(t);
  const results = await Promise.all(Array.from({ length: 30 }, (_, i) => reserve(i, 50)));
  assert.equal(results.filter(result => result.allowed).length, 24);
  assert.ok(results.filter(result => !result.allowed).every(result => result.scope === 'global' && result.retryAfter === 3));
  move(50);
  assert.equal((await reserve(100, 1)).allowed, true);
});

test('daily ceilings are hard after minute refill and reset only at UTC midnight', async t => {
  const { db, reserve, move } = fixture(t);
  for (let batch = 0; batch < 10; batch++) {
    const results = await Promise.all(Array.from({ length: 100 }, (_, i) => reserve(batch * 100 + i, 1)));
    assert.ok(results.every(result => result.allowed));
    move(minute);
  }
  const wait = (16 * 60 - 10) * 60;
  assert.deepEqual(await reserve(2000, 1), { allowed: false, scope: 'global', retryAfter: wait });
  move(wait * 1000 - 1);
  assert.deepEqual(await reserve(2000, 1), { allowed: false, scope: 'global', retryAfter: 1 });
  move(1);
  for (let batch = 0; batch < 5; batch++) {
    const results = await Promise.all(Array.from({ length: 20 }, (_, i) => reserve(batch * 20 + i, 50)));
    assert.ok(results.every(result => result.allowed));
    move(minute);
  }
  assert.equal((await reserve(2001, 1)).scope, 'global');
  const row = db.prepare('SELECT daily_requests,daily_photos FROM global_quota').get();
  assert.equal(row.daily_requests, 100);
  assert.equal(row.daily_photos, 5000);
});

test('rolls back both quota charges if a client update fails', async t => {
  const { db, injectFailure, reserve } = fixture(t);
  await reserve(1, 10);
  injectFailure(true);
  await assert.rejects(reserve(2, 20), /test write failure/);
  const row = db.prepare('SELECT daily_requests,daily_photos FROM global_quota').get();
  assert.equal(row.daily_requests, 1);
  assert.equal(row.daily_photos, 10);
  assert.equal(db.prepare('SELECT count(*) AS total FROM client_quota').get().total, 1);
});

test('prunes inactive client state only after its bucket fully refills', async t => {
  const { db, reserve, move } = fixture(t);
  await reserve(1, 50);
  move(minute - 1);
  await reserve(2, 50);
  const count = () => db.prepare('SELECT count(*) AS total FROM client_quota').get().total;
  assert.equal(count(), 2);
  move(1);
  await reserve(3, 50);
  assert.equal(count(), 2);
  assert.equal(db.prepare('SELECT client FROM client_quota WHERE client = ?').get(client(1)), undefined);
});

test('a clock reversal cannot refill either minute bucket or the daily budget', async t => {
  const { db, reserve, move, restart } = fixture(t);
  await Promise.all(Array.from({ length: 12 }, () => reserve(1, 1)));
  move(-2 * minute);
  restart();
  assert.deepEqual(await reserve(1, 1), { allowed: false, scope: 'client', retryAfter: 125 });
  assert.equal(db.prepare('SELECT daily_requests FROM global_quota').get().daily_requests, 12);
});
