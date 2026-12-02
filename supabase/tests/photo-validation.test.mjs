import assert from 'node:assert/strict';
import { test } from 'node:test';
import { crc32, deflateSync, gunzipSync } from 'node:zlib';
import { inspectPhoto, inspectPngMetadata, MAX_PNG_METADATA_BYTES } from '../../listing-photo-format.mjs';
import { MAX_PHOTO_BYTES, validatePhoto } from '../functions/_shared/photo-validation.mjs';

// Synthetic 32 by 24 fixtures (no user images).
const photos = {
  jpg: Buffer.from('/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAAYACADASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwBvX60UUVLd9XufbQg4Oy+H8vJeX5emxRRRUmwUUUUAFFFFAH//2Q==', 'base64'),
  png: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAACAAAAAYCAIAAAAUMWhjAAAAZklEQVR4nGMUWnV92/4jDDQDTNv2H/FytKGhBQwMDDS1gwlC0c4OJjiLRnYwIXNoYQcTGp/qdjBhClHXDiasolS0gwmXBLXsYMIjR5UczkS5EfjBqAUEwWgQEQSjQUQQjAYRAyEAAMVBITVDXT4AAAAAAElFTkSuQmCC', 'base64'),
  webp: Buffer.from('UklGRmIAAABXRUJQVlA4IFYAAABQAwCdASogABgAPm0ylkekIyIhKAgAgA2JZQC9hoAASHZEAAD+5c19FqUkWw2NpAcai2T2GT8UhqqiEqGHjFa9/MoEP+UjeqGEbacOhg410QTd+AAAAA==', 'base64')
};
const mimeTypes = { jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp' };

function pngChunk(type, payload) {
  const chunk = Buffer.alloc(payload.length + 12);
  chunk.writeUInt32BE(payload.length);
  chunk.write(type, 4);
  payload.copy(chunk, 8);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4);
  return chunk;
}

function pngWith(chunks) {
  return Buffer.concat([photos.png.subarray(0, 33), ...chunks, photos.png.subarray(-12)]);
}

function expectInvalid(bytes, extension) {
  const mimeType = mimeTypes[extension];
  // The format preflight must pass. Only full decoding should reject these samples.
  assert.deepEqual(inspectPhoto(bytes, extension, mimeType), { width: 32, height: 24, mimeType });
  return assert.rejects(() => validatePhoto(bytes, extension, mimeType), { code: 'invalid_photo' });
}

test('fully decodes JPEG, PNG and WebP', async () => {
  for (const [extension, mimeType] of Object.entries(mimeTypes)) {
    assert.deepEqual(await validatePhoto(photos[extension], extension, mimeType), { width: 32, height: 24, mimeType });
  }
});

test('rejects spoofed extensions, false MIME, text and appended content', async () => {
  await assert.rejects(() => validatePhoto(photos.png, 'jpg', 'image/jpeg'), { code: 'photo_format_mismatch' });
  await assert.rejects(() => validatePhoto(photos.jpg, 'jpg', 'image/png'), { code: 'photo_format_mismatch' });
  await assert.rejects(() => validatePhoto(Buffer.from('not an image'), 'jpg', 'image/jpeg'), { code: 'invalid_photo' });
  for (const [extension, mimeType] of Object.entries(mimeTypes)) {
    const withTrailer = Buffer.concat([photos[extension], Buffer.from([1, 2, 3])]);
    await assert.rejects(() => validatePhoto(withTrailer, extension, mimeType), { code: 'invalid_photo' });
  }
});

test('rejects truncated JPEG entropy with repaired EOI', async () => {
  const sos = photos.jpg.indexOf(Buffer.from([0xff, 0xda]));
  const scanData = sos + 2 + photos.jpg.readUInt16BE(sos + 2);
  await expectInvalid(Buffer.concat([photos.jpg.subarray(0, scanData + 2), photos.jpg.subarray(-2)]), 'jpg');
});

test('rejects corrupt PNG raster with valid chunk CRCs and zlib over-expansion', async () => {
  await expectInvalid(pngWith([pngChunk('IDAT', Buffer.from([120, 156, 0, 1, 2, 3]))]), 'png');
  const rowBytes = 32 * 3 + 1;
  const invalidFilter = Buffer.alloc(rowBytes * 24);
  invalidFilter[0] = 5;
  await expectInvalid(pngWith([pngChunk('IDAT', deflateSync(invalidFilter))]), 'png');
  await expectInvalid(pngWith([pngChunk('IDAT', deflateSync(Buffer.alloc(rowBytes * 24 + 1)))]), 'png');
  const extraStream = Buffer.concat([deflateSync(Buffer.alloc(rowBytes * 24)), deflateSync(Buffer.alloc(0))]);
  await expectInvalid(pngWith([pngChunk('IDAT', extraStream)]), 'png');
});

test('rejects truncated WebP entropy with repaired RIFF and chunk lengths', async () => {
  const truncated = Buffer.from(photos.webp.subarray(0, 36));
  truncated.writeUInt32LE(truncated.length - 8, 4);
  truncated.writeUInt32LE(truncated.length - 20, 16);
  await expectInvalid(truncated, 'webp');
  assert.equal((await validatePhoto(photos.webp, 'webp', 'image/webp')).width, 32);
});

test('limits dimensions, pixel count and encoded size before decoding', async () => {
  const encoded = photos.png.subarray(16, 29);
  for (const [width, height] of [[4097, 2], [4096, 4096]]) {
    const badHeader = Buffer.from(encoded);
    badHeader.writeUInt32BE(width);
    badHeader.writeUInt32BE(height, 4);
    const tooBig = Buffer.concat([photos.png.subarray(0, 8), pngChunk('IHDR', badHeader), photos.png.subarray(33)]);
    await assert.rejects(() => validatePhoto(tooBig, 'png', 'image/png'), { code: 'photo_dimensions' });
  }
  await assert.rejects(() => validatePhoto(new Uint8Array(MAX_PHOTO_BYTES + 1), 'png', 'image/png'), { code: 'photo_too_large' });
});

test('reports the independent JPEG decoding memory limit as a size limit', async () => {
  // A valid 4000 by 3000 synthetic progressive JPEG, gzipped to keep the fixture small.
  const image = gunzipSync(Buffer.from('H4sIAAAAAAACCu3PzU4TURzG4f/pSD/sEKZaEiSDfGiCJoRobaImmi5MSPQi2HIZvRUuwx2J4QJYSt2w4xJYEDgW2UBREuPGxfN7difvzJzJ3/NJVF92Pu9EShFpKvKP+BTtZrPVnGu3Wq1Op/2w7M+X3W755NHjhf7K8urTleW6Xnu+vbm2sfWsrl+8fbn16vVwOFzdfP/x3eDD9pvh4OolqdPplN1yaX5+abBerw/+uvwteu3u14X9Im1Eo5eKXsqHsfjrqrd6cHWc7hwXeRJlkaJRFdX05/Z3Q5IkSZIkSZIkSZIkSZIkSZIkSZIkSZIkSZIkSZIkSZIkSZIkSZIkSZIkSZIkSZIkSZIk6X+vlQ+jX6WZ05M8iXZKkeYa48scFznOc5zlOK3H0/1iL808cHT9QJHSKB3k2N27b9W4ufrzt5uj3337nruO1u/sJ1EWKRpRTHdVDgAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/tlhLPZSilsdneRJtFOR0qg6yLG7d9+qcXPVr2ZGcT1KMR2NL3Nc5DjPcZbjtB7n45/7R6EZbZ8BAA==', 'base64'));
  assert.equal(inspectPhoto(image, 'jpg', 'image/jpeg').width, 4000);
  await assert.rejects(() => validatePhoto(image, 'jpg', 'image/jpeg'), { code: 'photo_dimensions' });
});

test('accepts bounded compressed PNG metadata and rejects oversized and animated PNGs', async () => {
  const textPrefix = Buffer.from('Comment\0\0');
  const ztxt = (size) => pngChunk('zTXt', Buffer.concat([textPrefix, deflateSync(Buffer.alloc(size, 65))]));
  const originalIdat = photos.png.subarray(33, -12);
  const regular = pngWith([ztxt(30), originalIdat]);
  assert.equal((await validatePhoto(regular, 'png', 'image/png')).width, 32);
  await inspectPngMetadata(regular);
  const oversized = pngWith([ztxt(MAX_PNG_METADATA_BYTES + 1), originalIdat]);
  await expectInvalid(oversized, 'png');
  await assert.rejects(() => inspectPngMetadata(oversized), { code: 'invalid_photo' });
  const animated = pngWith([pngChunk('acTL', Buffer.from([0, 0, 0, 2, 0, 0, 0, 0])), originalIdat]);
  await assert.rejects(() => validatePhoto(animated, 'png', 'image/png'), { code: 'invalid_photo' });
});
