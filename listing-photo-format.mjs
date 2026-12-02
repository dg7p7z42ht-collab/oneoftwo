export const MAX_PHOTO_BYTES = 10 * 1024 * 1024;
export const MAX_PHOTO_DIMENSION = 4096;
export const MAX_PHOTO_PIXELS = 12000000;
export const MAX_PNG_METADATA_BYTES = 4 * 1024 * 1024;

const mimeByExtension = new Map([
  ['jpg', 'image/jpeg'], ['png', 'image/png'], ['webp', 'image/webp']
]);
const pngSignature = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const pngChannelsByType = new Map([[0, 1], [2, 3], [3, 1], [4, 2], [6, 4]]);
const pngDepthsByType = new Map([[0, [1, 2, 4, 8, 16]], [2, [8, 16]],
  [3, [1, 2, 4, 8]], [4, [8, 16]], [6, [8, 16]]]);
const crcTable = Uint32Array.from({ length: 256 }, (_, value) => {
  for (let bit = 0; bit < 8; bit++) {
    value = (value >>> 1) ^ ((value & 1) === 0 ? 0 : 0xedb88320);
  }
  return value;
});

export class PhotoValidationError extends Error {
  constructor(code) {
    super(code);
    this.name = 'PhotoValidationError';
    this.code = code;
  }
}

function requireImage(condition) {
  if (!condition) throw new PhotoValidationError('invalid_photo');
}

function dimensions(width, height, bytesPerPixel = 1) {
  requireImage(width > 0 && height > 0);
  if (width > MAX_PHOTO_DIMENSION || height > MAX_PHOTO_DIMENSION || width * height > MAX_PHOTO_PIXELS ||
      width * height * bytesPerPixel > MAX_PHOTO_PIXELS * 4) {
    throw new PhotoValidationError('photo_dimensions');
  }
  return { width, height };
}

function typeAt(bytes, offset) {
  return String.fromCharCode(bytes[offset], bytes[offset + 1], bytes[offset + 2], bytes[offset + 3]);
}

function crc32(bytes, offset, end) {
  let crc = 0xffffffff;
  for (; offset < end; offset++) crc = (crc >>> 8) ^ crcTable[(crc ^ bytes[offset]) & 255];
  return (crc ^ 0xffffffff) >>> 0;
}

function inspectPng(bytes, view) {
  let size;
  let chunks = 0;
  let seenData = false;
  let dataEnded = false;
  for (let offset = 8; offset + 12 <= bytes.length;) {
    requireImage(++chunks <= 4096);
    const length = view.getUint32(offset);
    const type = typeAt(bytes, offset + 4);
    const payload = offset + 8;
    const end = payload + length;
    requireImage(end + 4 <= bytes.length && /^[A-Za-z]{4}$/.test(type));

    if (chunks === 1) {
      requireImage(type === 'IHDR' && length === 13);
      const depth = bytes[payload + 8];
      const color = bytes[payload + 9];
      requireImage(pngDepthsByType.get(color)?.includes(depth) && bytes[payload + 10] === 0 &&
        bytes[payload + 11] === 0 && bytes[payload + 12] <= 1);
      size = dimensions(view.getUint32(payload), view.getUint32(payload + 4),
        pngChannelsByType.get(color) * (depth === 16 ? 2 : 1));
    } else {
      requireImage(type !== 'IHDR');
    }

    requireImage(type !== 'acTL' && type !== 'fcTL' && type !== 'fdAT');
    requireImage(view.getUint32(end) === crc32(bytes, offset + 4, end));
    if (type === 'IDAT') {
      requireImage(!dataEnded);
      seenData = true;
    } else if (seenData) {
      dataEnded = true;
    }
    if (type === 'IEND') {
      requireImage(size && seenData && length === 0 && end + 4 === bytes.length);
      return size;
    }
    offset = end + 4;
  }
  throw new PhotoValidationError('invalid_photo');
}

// Used after inspectPhoto has checked the chunk boundaries and CRCs.
export function* pngChunks(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let offset = 8; offset < bytes.length;) {
    const length = view.getUint32(offset);
    const type = typeAt(bytes, offset + 4);
    yield { type, data: bytes.subarray(offset + 8, offset + 8 + length) };
    offset += length + 12;
  }
}

export function pngCompressedMetadata(type, chunk) {
  if (type !== 'iCCP' && type !== 'zTXt' && type !== 'iTXt') return null;
  const keywordEnd = chunk.subarray(0, 80).indexOf(0);
  requireImage(keywordEnd > 0);
  let start = keywordEnd + 2;
  if (type === 'iTXt') {
    const flag = chunk[keywordEnd + 1];
    requireImage((flag === 0 || flag === 1) && chunk[keywordEnd + 2] === 0);
    const languageEnd = chunk.indexOf(0, keywordEnd + 3);
    const translatedEnd = languageEnd < 0 ? -1 : chunk.indexOf(0, languageEnd + 1);
    requireImage(translatedEnd >= 0);
    if (flag === 0) return null;
    start = translatedEnd + 1;
  } else {
    requireImage(chunk[keywordEnd + 1] === 0);
  }
  requireImage(start < chunk.length);
  return chunk.subarray(start);
}

export async function boundedPngInflate(compressed, limit) {
  let total = 0;
  let offset = 0;
  const input = new ReadableStream({
    pull(controller) {
      // A small input chunk bounds the output enqueued by one transform before cancellation.
      controller.enqueue(compressed.subarray(offset, offset + 512));
      offset += 512;
      if (offset >= compressed.length) controller.close();
    }
  });
  const reader = input.pipeThrough(new DecompressionStream('deflate')).getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return total;
      total += value.length;
      requireImage(total <= limit);
    }
  } catch {
    throw new PhotoValidationError('invalid_photo');
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export async function inspectPngMetadata(bytes) {
  let remaining = MAX_PNG_METADATA_BYTES;
  for (const { type, data } of pngChunks(bytes)) {
    const compressed = pngCompressedMetadata(type, data);
    if (compressed) remaining -= await boundedPngInflate(compressed, remaining);
  }
}

function inspectJpeg(bytes, view) {
  let size;
  let scans = 0;
  let segments = 0;
  let inScan = false;
  for (let offset = 2; offset < bytes.length;) {
    if (inScan && bytes[offset] !== 255) {
      offset++;
      continue;
    }
    requireImage(bytes[offset++] === 255);
    while (bytes[offset] === 255) offset++;
    const marker = bytes[offset++];
    if (inScan && (marker === 0 || (marker >= 0xd0 && marker <= 0xd7))) continue;
    inScan = false;
    if (marker === 0xd9) {
      requireImage(size && scans > 0 && offset === bytes.length);
      return size;
    }
    requireImage(marker >= 0xc0 && marker !== 0xd8 && !(marker >= 0xd0 && marker <= 0xd7) &&
      marker !== 0xdc && offset + 2 <= bytes.length && ++segments <= 4096);
    const length = view.getUint16(offset);
    requireImage(length >= 2 && offset + length <= bytes.length);
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      requireImage(!size && [0xc0, 0xc1, 0xc2].includes(marker) && length >= 11 && bytes[offset + 2] === 8);
      const components = bytes[offset + 7];
      requireImage([1, 3, 4].includes(components) && length === 8 + components * 3);
      size = dimensions(view.getUint16(offset + 5), view.getUint16(offset + 3));
    }
    if (marker === 0xda) {
      requireImage(size && length >= 8 && ++scans <= 64);
      inScan = true;
    }
    offset += length;
  }
  throw new PhotoValidationError('invalid_photo');
}

function le24(bytes, offset) {
  return bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16);
}

function inspectWebp(bytes, view) {
  requireImage(bytes.length >= 20 && view.getUint32(4, true) + 8 === bytes.length);
  let canvas;
  let image;
  let chunks = 0;
  for (let offset = 12; offset < bytes.length;) {
    requireImage(offset + 8 <= bytes.length && ++chunks <= 1024);
    const type = typeAt(bytes, offset);
    const length = view.getUint32(offset + 4, true);
    const payload = offset + 8;
    const end = payload + length;
    const next = end + (length & 1);
    requireImage(next <= bytes.length && (!(length & 1) || bytes[end] === 0) &&
      type !== 'ANIM' && type !== 'ANMF');
    if (chunks === 1) requireImage(['VP8X', 'VP8 ', 'VP8L'].includes(type));

    if (type === 'VP8X') {
      requireImage(chunks === 1 && length === 10 && (bytes[payload] & 0xc3) === 0 &&
        le24(bytes, payload + 1) === 0);
      canvas = dimensions(le24(bytes, payload + 4) + 1, le24(bytes, payload + 7) + 1);
    } else if (type === 'VP8 ') {
      requireImage(!image && length >= 10 && (bytes[payload] & 1) === 0 &&
        le24(bytes, payload + 3) === 0x2a019d);
      image = dimensions(view.getUint16(payload + 6, true) & 0x3fff, view.getUint16(payload + 8, true) & 0x3fff);
    } else if (type === 'VP8L') {
      requireImage(!image && length >= 5 && bytes[payload] === 0x2f);
      const packed = view.getUint32(payload + 1, true);
      requireImage(packed >>> 29 === 0);
      image = dimensions((packed & 0x3fff) + 1, ((packed >>> 14) & 0x3fff) + 1);
    }
    offset = next;
  }
  requireImage(image && (!canvas || (canvas.width === image.width && canvas.height === image.height)));
  return image;
}

export function inspectPhoto(bytes, extension, mimeType) {
  requireImage(bytes instanceof Uint8Array && bytes.length > 0);
  if (bytes.length > MAX_PHOTO_BYTES) throw new PhotoValidationError('photo_too_large');
  const actual = pngSignature.every((byte, index) => byte === bytes[index]) ? 'png' :
    bytes[0] === 255 && bytes[1] === 216 ? 'jpg' :
    bytes.length >= 12 && typeAt(bytes, 0) === 'RIFF' && typeAt(bytes, 8) === 'WEBP' ? 'webp' : null;
  requireImage(actual);
  if (extension !== actual || mimeType !== mimeByExtension.get(actual)) {
    throw new PhotoValidationError('photo_format_mismatch');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const parser = actual === 'png' ? inspectPng : actual === 'jpg' ? inspectJpeg : inspectWebp;
  return { ...parser(bytes, view), mimeType };
}
