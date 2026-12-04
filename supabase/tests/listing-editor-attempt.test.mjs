import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';

const editorUrl = new URL('../../listing-editor.js', import.meta.url);
const home = 'http://127.0.0.1:8080/add-listing.html';
const accountA = '10000000-0000-4000-8000-000000000001';
const accountB = '10000000-0000-4000-8000-000000000002';

class BrowserStorage {
  values = new Map();
  writes = [];
  get length() { return this.values.size; }
  key(index) { return [...this.values.keys()][index] ?? null; }
  getItem(key) { return this.values.get(key) ?? null; }
  setItem(key, value) {
    this.writes.push(String(value));
    this.values.set(key, String(value));
  }
  removeItem(key) { this.values.delete(key); }
}

class Field {
  value = '';
  dataset = {};
  validity = {};
  files = [];
  events = new Map();
  children = new Map();
  addEventListener(event, callback) { this.events.set(event, callback); }
  reportValidity() { return true; }
  querySelector(selector) {
    if (selector === 'input[name="type"]:checked') return { value: 'available' };
    if (!this.children.has(selector)) this.children.set(selector, new Field());
    return this.children.get(selector);
  }
  querySelectorAll() { return []; }
  setCustomValidity() {}
  focus() {}
  removeAttribute(name) { delete this[name]; }
  click() { return this.events.get('click')?.({ preventDefault() {} }); }
  dispatchEvent(event) { this.events.get(event.type)?.(event); }
}

function newDatabase() {
  const rows = new Map();
  const inserts = [];
  const updates = [];
  const lookups = [];
  const insertEffects = [];
  const lookupEffects = [];
  async function insert(payload, browser) {
    assert.equal(payload.user_id, browser.account);
    const stored = [...browser.localStorage.values.values()].some(value => value.includes(payload.client_request_id));
    const linked = browser.url.searchParams.size > 0 && browser.url.search.includes(payload.client_request_id);
    inserts.push({ ...payload, stored, linked });
    let effect = insertEffects.shift();
    if (typeof effect === 'function') effect = effect(payload, browser);
    if (effect === 'lost-before-commit') return { error: { code: 'NETWORK' } };
    const id = randomUUID();
    if (rows.has(payload.client_request_id)) return { error: { code: '23505' } };
    if (effect === 'foreign-conflict') {
      rows.set(payload.client_request_id, { ...payload, id, user_id: accountB, title: 'Private second-account draft' });
      return { error: { code: '23505' } };
    }
    rows.set(payload.client_request_id, {
      ...payload, id, title: effect === 'concurrent-commit' ? 'Concurrent winner' : payload.title
    });
    if (effect === 'lost-after-commit') return { error: { code: 'NETWORK' } };
    if (effect === 'concurrent-commit') return { error: { code: '23505' } };
    return { data: { id, publication_status: payload.publication_status } };
  }
  function client(browser) {
    const result = run => ({ select() { return this; }, async maybeSingle() { return run(); } });
    return {
      supabaseUrl: 'http://127.0.0.1:54321',
      auth: { async getUser() { return { data: { user: { id: browser.account } } }; } },
      rpc(name, args) {
        if (name === 'oneoftwo_listing_writes_enabled') return Promise.resolve({ data: true });
        assert.equal(name, 'oneoftwo_listing_for_edit');
        return result(() => {
          lookups.push({ owner: browser.account, request: args.request_id });
          if (lookupEffects.shift() === 'offline') return { error: { code: 'NETWORK' } };
          const row = rows.get(args.request_id);
          return { data: row?.user_id === browser.account ? { ...row } : null };
        });
      },
      from(table) {
        assert.equal(table, 'listings');
        return {
          insert(payload) { return result(() => insert(payload, browser)); },
          update(payload) {
            const filters = {};
            const action = result(() => {
              const row = [...rows.values()].find(item => item.user_id === browser.account &&
                Object.entries(filters).every(([key, value]) => item[key] === value));
              if (!row) return { data: null };
              updates.push({ ...payload, id: row.id });
              Object.assign(row, payload);
              return { data: { id: row.id, publication_status: row.publication_status } };
            });
            return Object.assign(action, { eq(key, value) { filters[key] = value; return this; } });
          }
        };
      }
    };
  }
  return { client, rows, inserts, updates, lookups, insertEffects, lookupEffects };
}

function browser(account, localStorage = new BrowserStorage(), address = home) {
  return { account, localStorage, sessionStorage: new BrowserStorage(), url: new URL(address), historyState: null, locks: [] };
}

async function openEditor(instance, database, exercise) {
  const elements = new Map();
  const el = (id) => {
    if (!elements.has(id)) elements.set(id, new Field());
    return elements.get(id);
  };
  const original = new Map();
  function install(name, value) {
    original.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { configurable: true, value });
  }
  let start;
  const location = {
    get href() { return instance.url.href; },
    get search() { return instance.url.search; },
    get pathname() { return instance.url.pathname; },
    get origin() { return instance.url.origin; },
    assign(value) { instance.url = new URL(value, instance.url); },
    replace(value) { instance.url = new URL(value, instance.url); },
    toString() { return instance.url.href; }
  };
  const history = {
    get state() { return instance.historyState; },
    replaceState(state, _title, url) {
      instance.historyState = state;
      if (url !== undefined) instance.url = new URL(url, instance.url);
    },
    pushState(state, title, url) { this.replaceState(state, title, url); }
  };
  const client = database.client(instance);
  install('location', location);
  install('history', history);
  install('localStorage', instance.localStorage);
  install('sessionStorage', instance.sessionStorage);
  install('navigator', { locks: { async request(name, callback) { instance.locks.push(name); return callback(); } } });
  install('window', {
    location, history, localStorage: instance.localStorage, sessionStorage: instance.sessionStorage,
    addEventListener() {}, OneOfTwoI18n: { href: path => path, translate() {}, t: key => key }
  });
  install('OneOfTwoAuth', { getClient: () => client });
  install('document', { getElementById: el, addEventListener(name, callback) { if (name === 'DOMContentLoaded') start = callback; } });
  try {
    const url = new URL(editorUrl);
    url.searchParams.set('test', randomUUID());
    await import(url);
    start();
    await new Promise(resolve => setImmediate(resolve));
    const fill = title => { el('itemTitle').value = title; el('itemCategory').value = 'home'; };
    const save = () => el('saveDraftButton').click();
    const publish = () => el('publishListingButton').click();
    await exercise({ el, fill, save, publish, status: () => el('listingStatus').dataset.i18n });
  } finally {
    for (const [name, descriptor] of original) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete globalThis[name];
    }
  }
}

test('a committed draft with a lost response resumes after a full refresh without inserting again', async () => {
  const db = newDatabase();
  const tab = browser(accountA);
  db.insertEffects.push('lost-after-commit');
  await openEditor(tab, db, async ({ fill, save }) => {
    fill('Committed draft');
    await save();
  });
  assert.equal(db.inserts.length, 1);
  const committed = db.inserts[0];
  assert.ok(committed.stored && committed.linked, 'The first insert happened before preserving its attempt');
  assert.equal(tab.url.searchParams.get('attempt'), committed.client_request_id);
  await openEditor(tab, db, async ({ el, status }) => {
    assert.equal(el('itemTitle').value, 'Committed draft');
    assert.equal(status(), 'editor.draftRestored');
  });
  assert.equal(tab.url.searchParams.get('draft'), committed.client_request_id);
  assert.equal(tab.url.searchParams.has('attempt'), false);
  assert.equal(db.rows.size, 1);
  assert.equal(db.inserts.length, 1);
  assert.equal(db.updates.length, 0);
  assert.ok(db.lookups.some(item => item.owner === accountA && item.request === committed.client_request_id));
});

test('retrying a lost response restores the committed draft and leaves changed fields unpublished', async () => {
  const db = newDatabase();
  db.insertEffects.push('lost-after-commit');
  await openEditor(browser(accountA), db, async ({ el, fill, save, publish, status }) => {
    fill('Server accepted the draft');
    await save();
    assert.equal(status(), 'editor.saveError.save');
    fill('Different title after the lost response');
    el('itemImage').files = [new File(['Not a photo'], 'should-not-be-uploaded.png', { type: 'image/png' })];
    await publish();
    assert.equal(status(), 'editor.draftRestored');
    assert.equal(el('itemTitle').value, 'Server accepted the draft');
  });
  assert.equal(db.inserts.length, 1);
  assert.equal(db.updates.length, 0);
  assert.equal([...db.rows.values()][0].publication_status, 'draft');
});

test('a committed publication is rediscovered and shown after refreshing the lost response', async () => {
  const db = newDatabase();
  db.insertEffects.push('lost-after-commit');
  const tab = browser(accountA);
  await openEditor(tab, db, async ({ fill, publish }) => {
    fill('Published before the reply was lost');
    await publish();
  });
  await openEditor(tab, db, async ({ el, status }) => {
    assert.equal(status(), 'editor.published');
    assert.ok(el('listingResultLink').href.includes([...db.rows.values()][0].id));
    assert.equal(el('publishListingButton').disabled, true);
  });
  assert.equal(db.inserts.length, 1);
  assert.equal(db.updates.length, 0);
});

test('closing the browser during an unsuccessful save preserves the pending request for a later retry', async () => {
  const db = newDatabase();
  const first = browser(accountA);
  db.insertEffects.push('lost-before-commit');
  await openEditor(first, db, async ({ fill, save }) => {
    fill('Connection interrupted');
    await save();
  });
  const firstRequest = db.inserts[0].client_request_id;
  const reopened = browser(accountA, first.localStorage);
  await openEditor(reopened, db, async ({ fill, save }) => {
    fill('Connection interrupted');
    await save();
  });
  assert.equal(db.rows.size, 1);
  assert.equal(db.inserts.length, 2);
  assert.equal(db.inserts[1].client_request_id, firstRequest);
});

test('a double click issues only one insert', async () => {
  const db = newDatabase();
  await openEditor(browser(accountA), db, async ({ fill, save }) => {
    fill('Double click');
    await Promise.all([save(), save()]);
  });
  assert.equal(db.inserts.length, 1);
  assert.equal(db.rows.size, 1);
});

test('a conflicting insert rechecks the owner lookup to recover the concurrent winner without overwriting it', async () => {
  const db = newDatabase();
  db.insertEffects.push('concurrent-commit');
  await openEditor(browser(accountA), db, async ({ el, fill, save, status }) => {
    fill('Concurrent save');
    await save();
    assert.equal(el('itemTitle').value, 'Concurrent winner');
    assert.equal(status(), 'editor.draftRestored');
  });
  assert.equal(db.rows.size, 1);
  assert.equal(db.inserts.length, 1);
  assert.ok(db.lookups.filter(item => item.request === db.inserts[0].client_request_id).length >= 2);
  assert.equal(db.updates.length, 0);
});

test('a conflict on a request with no own listing cannot reveal or alter another account’s row', async () => {
  const db = newDatabase();
  db.insertEffects.push('foreign-conflict');
  await openEditor(browser(accountA), db, async ({ el, fill, save, status }) => {
    fill('Trying to save');
    await save();
    assert.equal(status(), 'editor.saveError.save');
    assert.equal(el('itemTitle').value, 'Trying to save');
    assert.equal(el('listingResult').hidden, true);
  });
  assert.equal([...db.rows.values()][0].user_id, accountB);
  assert.equal(db.updates.length, 0);
});

test('switching accounts preserves separate pending requests and cannot reuse the previous account attempt', async () => {
  const db = newDatabase();
  const first = browser(accountA);
  db.insertEffects.push('lost-before-commit');
  await openEditor(first, db, async ({ fill, save }) => {
    fill('First account');
    await save();
  });
  const second = browser(accountB, first.localStorage);
  await openEditor(second, db, async ({ fill, save }) => {
    fill('Second account');
    await save();
  });
  const back = browser(accountA, first.localStorage);
  await openEditor(back, db, async ({ fill, save }) => {
    fill('First account');
    await save();
  });
  assert.equal(db.inserts.length, 3);
  const [a, b, retry] = db.inserts;
  assert.notEqual(a.client_request_id, b.client_request_id);
  assert.equal(a.client_request_id, retry.client_request_id);
  assert.equal(db.rows.size, 2);
  assert.ok(!db.lookups.some(item => item.owner === accountB && item.request === a.client_request_id));
  assert.ok(first.locks.length && second.locks.length && back.locks.length);
  assert.deepEqual(new Set(first.locks), new Set(back.locks));
  assert.ok(first.locks.every(lock => !second.locks.includes(lock)));
  assert.deepEqual(new Set(first.localStorage.writes), new Set([a.client_request_id, b.client_request_id]));
  assert.ok(first.localStorage.writes.every(value => /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value)));
  assert.equal(first.sessionStorage.length + second.sessionStorage.length + back.sessionStorage.length, 0);
});

test('opening another account’s pending URL does not reuse it, while starting a new listing is explicit', async () => {
  const db = newDatabase();
  const first = browser(accountA);
  db.insertEffects.push('lost-before-commit');
  await openEditor(first, db, async ({ fill, save }) => {
    fill('Unfinished attempt');
    await save();
  });
  const foreignTab = browser(accountB, first.localStorage, first.url);
  await openEditor(foreignTab, db, async ({ el, fill, save, status }) => {
    assert.equal(status(), 'editor.attemptUnavailable');
    assert.equal(el('saveDraftButton').disabled, true);
    assert.equal(el('newListingLink').hidden, false);
    fill('Ignore the blocked controls');
    await save();
  });
  assert.equal(db.inserts.length, 1);
  const newTab = browser(accountA, first.localStorage, home + '?new=1');
  await openEditor(newTab, db, async ({ fill, save }) => {
    fill('Explicitly new listing');
    await save();
  });
  assert.equal(db.inserts.length, 2);
  assert.notEqual(db.inserts[1].client_request_id, db.inserts[0].client_request_id);
  assert.equal(db.rows.size, 1);
});

test('an auth change in the open form cannot save under the previous account', async () => {
  const db = newDatabase();
  const tab = browser(accountA);
  await openEditor(tab, db, async ({ fill, save, status }) => {
    fill('Old account form');
    tab.account = accountB;
    await save();
    assert.equal(status(), 'editor.saveError.session');
  });
  assert.deepEqual(db.inserts, []);
  assert.deepEqual(db.updates, []);
});

test('a failed attempt lookup and unavailable persistence stop before any listing write', async () => {
  const db = newDatabase();
  db.lookupEffects.push('offline');
  await openEditor(browser(accountA), db, async ({ fill, save, status }) => {
    fill('Lookup was interrupted');
    await save();
    assert.equal(status(), 'editor.saveError.read');
  });
  const storage = new BrowserStorage();
  storage.setItem = () => { throw new Error('Storage disabled'); };
  await openEditor(browser(accountA, storage), db, async ({ fill, save, status }) => {
    fill('Storage is unavailable');
    await save();
    assert.equal(status(), 'editor.saveError.attempt');
  });
  assert.deepEqual(db.inserts, []);
  assert.deepEqual(db.updates, []);
});

test('a confirmed draft can be opened explicitly and edited without creating a second listing', async () => {
  const db = newDatabase();
  const first = browser(accountA);
  await openEditor(first, db, async ({ fill, save, status }) => {
    fill('Original title');
    await save();
    assert.equal(status(), 'editor.draftSaved');
  });
  const edit = browser(accountA, new BrowserStorage(), first.url);
  await openEditor(edit, db, async ({ el, fill, save }) => {
    assert.equal(el('itemTitle').value, 'Original title');
    fill('Edited title');
    await save();
  });
  assert.equal(db.inserts.length, 1);
  assert.equal(db.updates.length, 1);
  assert.equal([...db.rows.values()][0].title, 'Edited title');
});

test('a late successful save does not clear a newer attempt established in another tab', async () => {
  const db = newDatabase();
  const tab = browser(accountA);
  const newer = randomUUID();
  db.insertEffects.push((payload, instance) => {
    const old = [...instance.localStorage.values].find(([, value]) => value.includes(payload.client_request_id));
    assert.ok(old);
    const [key, value] = old;
    instance.localStorage.setItem(key, value.replace(payload.client_request_id, newer));
  });
  await openEditor(tab, db, async ({ fill, save, status }) => {
    fill('A slower save from another tab');
    await save();
    assert.equal(status(), 'editor.draftSaved');
  });
  assert.ok([...tab.localStorage.values.values()].some(value => value.includes(newer)));
});
