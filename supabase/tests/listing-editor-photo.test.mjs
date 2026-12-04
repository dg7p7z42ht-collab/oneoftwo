import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { crc32, deflateSync } from 'node:zlib';
import { MAX_PHOTO_BYTES, MAX_PNG_METADATA_BYTES } from '../../listing-photo-format.mjs';

const editorUrl = new URL('../../listing-editor.js', import.meta.url);
const translationsUrl = new URL('../../i18n-listing.js', import.meta.url);
const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGOQb7/3HwAE0QKEx9eF0gAAAABJRU5ErkJggg==', 'base64');
const path = 'photos/4f6da450-132a-454c-bd85-e02c576a0f42.png';
const sessionId = '99fbba13-f613-40e8-8966-97f908c08678';
const photo = (bytes = image, name = 'photo.png', type = 'image/png') => new File([bytes], name, { type });

function pngWithText(payload) {
  const header = Buffer.from('zTXt');
  const data = Buffer.concat([Buffer.from('Comment\0\0'), deflateSync(payload)]);
  const chunk = Buffer.alloc(data.length + 12);
  chunk.writeUInt32BE(data.length);
  header.copy(chunk, 4);
  data.copy(chunk, 8);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4);
  const ihdrEnd = 33;
  return Buffer.concat([image.subarray(0, ihdrEnd), chunk, image.subarray(ihdrEnd)]);
}

class Element {
  constructor(value = '') {
    this.value = value;
    this.dataset = {};
    this.files = [];
    this.validity = {};
    this.handlers = new Map();
  }
  addEventListener(event, handler) { this.handlers.set(event, handler); }
  reportValidity() { return true; }
  querySelector() { return { value: 'available' }; }
  querySelectorAll() { return []; }
  focus() {}
  removeAttribute(name) { delete this[name]; }
}

async function withEditor(options, exercise) {
  const elements = new Map();
  const el = (id) => {
    if (!elements.has(id)) elements.set(id, new Element());
    return elements.get(id);
  };
  el('itemTitle').value = 'Test item';
  el('itemCategory').value = 'home';
  let url = new URL('http://127.0.0.1:8080/add-listing.html');
  const values = new Map();
  const localStorage = {
    getItem(key) { return values.get(key) ?? null; },
    setItem(key, value) { values.set(key, String(value)); },
    removeItem(key) { values.delete(key); }
  };
  const location = {
    get href() { return url.href; },
    get origin() { return url.origin; },
    get pathname() { return url.pathname; },
    get search() { return url.search; }
  };
  const history = { replaceState(_state, _title, path) { url = new URL(path, url); } };
  const calls = { decode: 0, reserve: [], verify: [], write: [] };
  const client = {
    supabaseUrl: 'http://127.0.0.1:54321',
    auth: { async getUser() { return { data: { user: { id: sessionId } } }; } },
    rpc(name, args) {
      if (name === 'oneoftwo_listing_writes_enabled') return Promise.resolve({ data: !options.paused });
      if (name === 'oneoftwo_listing_for_edit') return { async maybeSingle() { return { data: null }; } };
      assert.equal(name, 'oneoftwo_reserve_listing_photo');
      const request = url.searchParams.get('attempt');
      assert.match(request, /^[0-9a-f-]{36}$/);
      assert.ok([...values.values()].some(value => value.includes(request)), 'The attempt must be durable before reserving a photo');
      calls.reserve.push(args);
      return Promise.resolve({ data: path });
    },
    functions: {
      async invoke(name, input) {
        calls.verify.push({ name, ...input });
        return options.uploadResults?.shift() ?? { data: { verified: true } };
      }
    },
    from(table) {
      assert.equal(table, 'listings');
      return {
        insert(payload) {
          calls.write.push(payload);
          return {
            select(fields) {
              assert.equal(fields, 'id,publication_status');
              return { async maybeSingle() { return { data: { id: 'test-listing', publication_status: payload.publication_status } }; } };
            }
          };
        }
      };
    },
    storage: { from() { throw new Error('Editor must never upload a new photo directly to Storage'); } }
  };

  const previous = new Map();
  function install(name, value) {
    previous.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { configurable: true, value });
  }
  let start;
  install('document', { getElementById: el, addEventListener(name, callback) { if (name === 'DOMContentLoaded') start = callback; } });
  install('location', location);
  install('history', history);
  install('localStorage', localStorage);
  install('navigator', { locks: { async request(_name, callback) { return callback(); } } });
  install('window', { location, history, localStorage, OneOfTwoI18n: { href: path => path, translate() {}, t: key => key } });
  install('OneOfTwoAuth', { getClient: () => client });
  install('createImageBitmap', async () => {
    calls.decode++;
    if (options.decodeError) throw new Error('Unsupported or damaged image');
    return { width: 1, height: 1, close() {} };
  });
  try {
    const url = new URL(editorUrl);
    url.searchParams.set('test', crypto.randomUUID());
    await import(url);
    start();
    await new Promise(resolve => setImmediate(resolve));
    await exercise({
      el, calls,
      choose(file) {
        el('itemImage').files = [file];
        el('itemImage').handlers.get('change')();
      },
      save: () => el('saveDraftButton').handlers.get('click')(),
      preview: () => el('listingForm').handlers.get('submit')({ preventDefault() {} }),
      status: () => el('listingStatus').dataset.i18n
    });
  } finally {
    for (const [name, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete globalThis[name];
    }
  }
}

test('invalid formats, declarations and byte sizes never reach the decoder, reservation or upload', async () => {
  await withEditor({}, async ({ calls, choose, save, status }) => {
    const oversizedRaster = Buffer.from(image);
    oversizedRaster.writeUInt32BE(4097, 16);
    const cases = [
      [photo(Buffer.from('This is not a JPEG.'), 'photo.jpg', 'image/jpeg'), 'editor.invalidPhoto'],
      [photo(image, 'photo.jpg', 'image/jpeg'), 'editor.photoFormatMismatch'],
      [photo(image, 'photo.png', 'image/jpeg'), 'editor.photoFormatMismatch'],
      [photo(image.subarray(0, -12)), 'editor.invalidPhoto'],
      [photo(oversizedRaster), 'editor.photoDimensions'],
      [photo(Buffer.alloc(0)), 'editor.invalidPhoto'],
      [photo(Buffer.alloc(MAX_PHOTO_BYTES + 1)), 'editor.photoTooLarge']
    ];
    for (const [file, expected] of cases) {
      choose(file);
      await save();
      assert.equal(status(), expected, file.name);
    }
    assert.deepEqual(calls, { decode: 0, reserve: [], verify: [], write: [] });
  });
});

test('preview and saving stop when the browser decoder rejects a structurally valid image', async () => {
  await withEditor({ decodeError: true }, async ({ calls, choose, save, preview, status }) => {
    choose(photo());
    await preview();
    assert.equal(status(), 'editor.invalidPhoto');
    await save();
    assert.equal(status(), 'editor.invalidPhoto');
    assert.deepEqual(calls, { decode: 1, reserve: [], verify: [], write: [] });
  });
});

test('PNG metadata has a bounded expansion before native decoding and reservation', async () => {
  await withEditor({}, async ({ calls, choose, save, preview, status }) => {
    choose(photo(pngWithText(Buffer.alloc(MAX_PNG_METADATA_BYTES + 1, 0x61))));
    await preview();
    assert.equal(status(), 'editor.invalidPhoto');
    await save();
    assert.equal(status(), 'editor.invalidPhoto');
    assert.deepEqual(calls, { decode: 0, reserve: [], verify: [], write: [] });

    choose(photo(pngWithText(Buffer.from('Ordinary compressed PNG comment'))));
    await save();
    assert.equal(status(), 'editor.draftSaved');
    assert.equal(calls.decode, 1);
    assert.equal(calls.reserve.length, 1);
    assert.equal(calls.verify.length, 1);
    assert.equal(calls.write.length, 1);
  });
});

test('only confirmed server validation attaches the photo and a retry reuses its reservation and bytes', async () => {
  const uploadResults = [
    { data: { verified: false } },
    { data: { verified: true } }
  ];
  await withEditor({ uploadResults }, async ({ calls, choose, save, status }) => {
    choose(photo());
    await save();
    assert.equal(status(), 'editor.saveError.photo');
    assert.deepEqual(calls.write, []);
    await save();
    assert.equal(status(), 'editor.draftSaved');
    assert.equal(calls.decode, 1);
    assert.deepEqual(calls.reserve, [{ extension: 'png' }]);
    assert.equal(calls.verify.length, 2);
    assert.equal(calls.verify[0].body, calls.verify[1].body);
    for (const request of calls.verify) {
      assert.equal(request.name, 'listing-photo-verify-upload');
      assert.deepEqual(request.headers, { 'Content-Type': 'image/png', 'x-oneoftwo-photo-path': path });
      assert.deepEqual(Buffer.from(request.body), image);
    }
    assert.equal(calls.write.length, 1);
    assert.equal(calls.write[0].image_path, path);
    assert.equal(calls.write[0].image_url, null);
  });
});

test('server validation refinements are localized and never counted as a successful upload', async () => {
  const uploadResults = [
    { error: { context: Response.json({ error: 'photo_dimensions' }, { status: 422 }) } },
    { error: { context: Response.json({ error: 'photo_conflict' }, { status: 409 }) } }
  ];
  await withEditor({ uploadResults }, async ({ calls, choose, save, status }) => {
    choose(photo());
    await save();
    assert.equal(status(), 'editor.photoDimensions');
    await save();
    assert.equal(status(), 'editor.photoUploadConflict');
    assert.equal(calls.reserve.length, 1);
    assert.equal(calls.verify.length, 2);
    assert.deepEqual(calls.write, []);
  });

  let languages;
  runInNewContext(await readFile(translationsUrl, 'utf8'), {
    window: { OneOfTwoI18n: { register(dictionary) { languages = dictionary; } } }
  });
  for (const key of ['checkingPhoto', 'invalidPhoto', 'photoFormatMismatch', 'photoTooLarge', 'photoDimensions', 'photoUploadConflict']) {
    const values = ['en', 'pl', 'de'].map(lang => languages[lang]['editor.' + key]);
    assert.ok(values.every(value => typeof value === 'string' && value.length > 10), key);
    assert.equal(new Set(values).size, 3, key);
  }
});

test('a paused gate preserves preview without reserving or uploading a photo', async () => {
  await withEditor({ paused: true }, async ({ calls, choose, save, preview, el }) => {
    choose(photo());
    await save();
    assert.equal(el('saveDraftButton').disabled, true);
    assert.equal(el('publishListingButton').disabled, true);
    await preview();
    assert.equal(el('preview').hidden, false);
    assert.equal(calls.decode, 1);
    assert.deepEqual(calls.reserve, []);
    assert.deepEqual(calls.verify, []);
    assert.deepEqual(calls.write, []);
  });
});
