'use strict';

// Reads an 8-bit, non-interlaced RGB or RGBA PNG and checks that recorded mask boxes were painted
// in the mask colour. Route screenshots use it before the image is attached and again before the
// nightly upload admits the image.
const { inflateSync } = require('node:zlib');

const MASK_COLOR = '#FF00FF';
const maskRgb = [0xff, 0x00, 0xff];
const tolerance = 2;
const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function readPngHeader(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 33 || !buffer.subarray(0, 8).equals(signature) ||
      buffer.toString('latin1', 12, 16) !== 'IHDR') {
    throw new Error('PNG_INVALID');
  }
  const header = {
    width: buffer.readUInt32BE(16),
    height: buffer.readUInt32BE(20),
    bitDepth: buffer[24],
    colorType: buffer[25],
    interlace: buffer[28],
  };
  if (header.width < 1 || header.height < 1) throw new Error('PNG_INVALID');
  return header;
}

function decodePng(buffer) {
  const header = readPngHeader(buffer);
  const channels = { 2: 3, 6: 4 }[header.colorType];
  if (header.bitDepth !== 8 || !channels || header.interlace !== 0) throw new Error('PNG_UNSUPPORTED');
  const chunks = [];
  let offset = 8;
  while (offset + 12 <= buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.toString('latin1', offset + 4, offset + 8);
    if (offset + 12 + length > buffer.length) throw new Error('PNG_INVALID');
    if (type === 'IDAT') chunks.push(buffer.subarray(offset + 8, offset + 8 + length));
    offset += 12 + length;
    if (type === 'IEND') break;
  }
  const raw = inflateSync(Buffer.concat(chunks));
  const stride = header.width * channels;
  if (raw.length !== (stride + 1) * header.height) throw new Error('PNG_INVALID');
  const pixels = Buffer.alloc(stride * header.height);
  for (let y = 0; y < header.height; y += 1) {
    const filter = raw[y * (stride + 1)];
    const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const out = pixels.subarray(y * stride, (y + 1) * stride);
    const prior = y > 0 ? pixels.subarray((y - 1) * stride, y * stride) : null;
    for (let i = 0; i < stride; i += 1) {
      const a = i >= channels ? out[i - channels] : 0;
      const b = prior ? prior[i] : 0;
      const c = prior && i >= channels ? prior[i - channels] : 0;
      let value;
      if (filter === 0) value = line[i];
      else if (filter === 1) value = line[i] + a;
      else if (filter === 2) value = line[i] + b;
      else if (filter === 3) value = line[i] + ((a + b) >> 1);
      else if (filter === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        value = line[i] + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c);
      } else throw new Error('PNG_INVALID');
      out[i] = value & 0xff;
    }
  }
  return { ...header, channels, pixels };
}

// Sample points inside each box, in CSS pixels, scaled to image pixels by the device scale.
function samplePoints({ x, y, width, height }) {
  const inset = 2;
  const center = [x + width / 2, y + height / 2];
  if (width <= inset * 3 || height <= inset * 3) return [center];
  return [
    center,
    [x + inset, y + inset],
    [x + width - inset, y + inset],
    [x + inset, y + height - inset],
    [x + width - inset, y + height - inset],
  ];
}

// Returns null when every box was painted in the mask colour, or a fixed failure code.
function findUnpaintedMask(buffer, viewport, boxes) {
  let image;
  try {
    image = decodePng(buffer);
  } catch {
    return 'MASK_NOT_PAINTED';
  }
  const valid = value => typeof value === 'number' && Number.isFinite(value);
  if (!viewport || !valid(viewport.width) || !valid(viewport.height) || viewport.width < 1 ||
      !Array.isArray(boxes) || boxes.length < 1) {
    return 'MASK_NOT_PAINTED';
  }
  const scale = image.width / viewport.width;
  if (!Number.isInteger(scale) || scale < 1 || image.height !== viewport.height * scale) return 'MASK_NOT_PAINTED';
  for (const box of boxes) {
    if (!box || ![box.x, box.y, box.width, box.height].every(valid) || box.width <= 0 || box.height <= 0) {
      return 'MASK_NOT_PAINTED';
    }
    for (const [px, py] of samplePoints(box)) {
      const ix = Math.floor(px * scale);
      const iy = Math.floor(py * scale);
      if (ix < 0 || iy < 0 || ix >= image.width || iy >= image.height) return 'MASK_NOT_PAINTED';
      const at = (iy * image.width + ix) * image.channels;
      if (maskRgb.some((channel, index) => Math.abs(image.pixels[at + index] - channel) > tolerance)) {
        return 'MASK_NOT_PAINTED';
      }
    }
  }
  return null;
}

module.exports = { MASK_COLOR, decodePng, findUnpaintedMask, readPngHeader };
