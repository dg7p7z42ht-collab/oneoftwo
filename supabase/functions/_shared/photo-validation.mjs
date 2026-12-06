import { decode as decodePng } from 'fast-png';
import jpeg from 'jpeg-js';
import createWebpDecoder from 'wasm-webp/dist/esm/webp-wasm.js';
import { boundedPngInflate, inspectPhoto, inspectPngMetadata, MAX_PHOTO_PIXELS, PhotoValidationError,
  pngChunks } from '../../../listing-photo-format.mjs';
import { webpWasmGzip, webpWasmSha256 } from './webp-third-party/webp-wasm-data.mjs';

export { MAX_PHOTO_BYTES, PhotoValidationError } from '../../../listing-photo-format.mjs';

let webpModule;
const adam7Passes = [[0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4],
  [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2]];
const pngChannelsByType = new Map([[0, 1], [2, 3], [3, 1], [4, 2], [6, 4]]);

function invalid() {
  throw new PhotoValidationError('invalid_photo');
}

function scanlineBytes(width, height, bitsPerPixel, interlace) {
  const passes = interlace ? adam7Passes : [[0, 0, 1, 1]];
  return passes.reduce((size, [left, top, dx, dy]) => {
    const columns = Math.ceil((width - left) / dx);
    const rows = Math.ceil((height - top) / dy);
    return columns <= 0 || rows <= 0 ? size : size + (Math.ceil(columns * bitsPerPixel / 8) + 1) * rows;
  }, 0);
}

async function checkPngStreams(bytes, width, height) {
  await inspectPngMetadata(bytes);
  const idat = new Uint8Array(bytes.length);
  let idatSize = 0;
  for (const { type, data } of pngChunks(bytes)) {
    if (type !== 'IDAT') continue;
    idat.set(data, idatSize);
    idatSize += data.length;
  }
  const bitsPerPixel = bytes[24] * pngChannelsByType.get(bytes[25]);
  const expected = scanlineBytes(width, height, bitsPerPixel, bytes[28]);
  // In addition to CRCs, ensure zlib terminates correctly and does not expand beyond the raster size.
  if (await boundedPngInflate(idat.subarray(0, idatSize), expected) !== expected) invalid();
}

async function loadWebpModule() {
  const gzip = Uint8Array.from(atob(webpWasmGzip), character => character.charCodeAt(0));
  const stream = new Blob([gzip]).stream().pipeThrough(new DecompressionStream('gzip'));
  const bytes = await new Response(stream).arrayBuffer();
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  if (Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('') !== webpWasmSha256) {
    throw new Error('Unexpected WebP decoder binary');
  }
  return WebAssembly.compile(bytes);
}

async function getWebpDecoder() {
  webpModule ??= loadWebpModule();
  const module = await webpModule;
  const decoder = await createWebpDecoder({
    instantiateWasm(imports, receive) {
      const instance = new WebAssembly.Instance(module, imports);
      receive(instance, module);
      return instance.exports;
    }
  });
  if (decoder.decoder_version() !== '1.3.2') throw new Error('Unexpected WebP decoder version');
  return decoder;
}

export async function validatePhoto(bytes, extension, mimeType) {
  const dimensions = inspectPhoto(bytes, extension, mimeType);
  const webp = extension === 'webp' ? await getWebpDecoder() : null;
  let decoded;
  try {
    if (extension === 'jpg') {
      decoded = jpeg.decode(bytes, { tolerantDecoding: false, useTArray: true, formatAsRGBA: false,
        maxResolutionInMP: MAX_PHOTO_PIXELS / 1000000, maxMemoryUsageInMB: 112 });
    } else if (extension === 'png') {
      await checkPngStreams(bytes, dimensions.width, dimensions.height);
      decoded = decodePng(bytes, { checkCrc: true });
    } else {
      decoded = webp.decodeRGBA(bytes);
    }
  } catch (error) {
    if (extension === 'jpg' && /^maxMemoryUsageInMB limit exceeded/.test(error?.message)) {
      throw new PhotoValidationError('photo_dimensions');
    }
    invalid();
  }
  if (!decoded || decoded.width !== dimensions.width || decoded.height !== dimensions.height || !decoded.data?.length) {
    invalid();
  }
  return dimensions;
}
