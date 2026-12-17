const { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { deflateSync } = require('node:zlib');
const { expected, verifyCaptures } = require('../../../scripts/ci-hosted/console-rotation-captures.cjs');
const { decodePng, findUnpaintedMask } = require('../../../scripts/ci-hosted/png-mask-samples.cjs');

const sha = 'c'.repeat(40);
const viewport = { width: 40, height: 30 };
const box = { x: 10, y: 5, width: 20, height: 10 };

function crc32(buffer) {
  let crc = ~0;
  for (const byte of buffer) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return ~crc >>> 0;
}

function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
}

// Paints white with magenta boxes. Filter 1 (Sub) on odd rows exercises the unfilter path.
function png({ width, height }, boxes, { scale = 1, channels = 4 } = {}) {
  const w = width * scale;
  const h = height * scale;
  const rows = [];
  for (let y = 0; y < h; y += 1) {
    const pixels = Buffer.alloc(w * channels);
    for (let x = 0; x < w; x += 1) {
      const inside = boxes.some(b => x >= b.x * scale && x < (b.x + b.width) * scale &&
        y >= b.y * scale && y < (b.y + b.height) * scale);
      const rgba = inside ? [255, 0, 255, 255] : [255, 255, 255, 255];
      rgba.slice(0, channels).forEach((value, index) => { pixels[x * channels + index] = value; });
    }
    if (y % 2) {
      const filtered = Buffer.alloc(pixels.length);
      for (let i = 0; i < pixels.length; i += 1) filtered[i] = (pixels[i] - (i >= channels ? pixels[i - channels] : 0)) & 0xff;
      rows.push(Buffer.concat([Buffer.from([1]), filtered]));
    } else {
      rows.push(Buffer.concat([Buffer.from([0]), pixels]));
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(w, 0);
  header.writeUInt32BE(h, 4);
  header[8] = 8;
  header[9] = channels === 4 ? 6 : 2;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(Buffer.concat(rows))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

test('decodes filtered RGB and RGBA rows', () => {
  for (const channels of [3, 4]) {
    const image = decodePng(png(viewport, [box], { channels }));
    expect([image.width, image.height, image.channels]).toEqual([40, 30, channels]);
    const at = (12 * 40 + 15) * channels;
    expect([...image.pixels.subarray(at, at + 3)]).toEqual([255, 0, 255]);
  }
});

test('accepts only images whose recorded mask boxes are painted', () => {
  expect(findUnpaintedMask(png(viewport, [box]), viewport, [box])).toBeNull();
  expect(findUnpaintedMask(png(viewport, [box], { scale: 2 }), viewport, [box])).toBeNull();
  // The mask moved after the coverage check: the recorded box is no longer painted.
  expect(findUnpaintedMask(png(viewport, [{ ...box, y: 15 }]), viewport, [box])).toBe('MASK_NOT_PAINTED');
  // A box painted only at its centre still fails at the corner samples.
  expect(findUnpaintedMask(png(viewport, [{ x: 18, y: 8, width: 4, height: 4 }]), viewport, [box]))
    .toBe('MASK_NOT_PAINTED');
  expect(findUnpaintedMask(png(viewport, [box]), viewport, [])).toBe('MASK_NOT_PAINTED');
  expect(findUnpaintedMask(png(viewport, [box]), { width: 40, height: 60 }, [box])).toBe('MASK_NOT_PAINTED');
  expect(findUnpaintedMask(png(viewport, [box]), viewport, [{ ...box, y: 28 }])).toBe('MASK_NOT_PAINTED');
  expect(findUnpaintedMask(Buffer.from('not a png'), viewport, [box])).toBe('MASK_NOT_PAINTED');
});

describe('admits the exact Design rotation set', () => {
  let root;
  beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'console-rotation-')); });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  function write(item, record = {}) {
    const dir = join(root, item.locale, 'console-test-' + item.capture);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, item.name + '.png'), png(viewport, [box]));
    writeFileSync(join(dir, item.name + '.json'), JSON.stringify({
      role: item.role, outcome: 'CAPTURED', image: item.name + '.png', routePath: item.routePath,
      checkoutSha: sha, viewport, maskBoxes: [box], ...record,
    }));
    return dir;
  }

  test('pins 8 routes in both locales to Design rotation numbers', () => {
    expect(expected.map(({ name }) => name)).toEqual([
      '1-dashboard-en', '17-commands-shipments-create-en', '45-operate-shipments-en',
      '50-operations-pickups-requests-en', '51-operations-pickups-waves-en', '53-operations-routes-en',
      '55-operations-shipment-amend-cancel-en', '62-resources-shipments-new-en',
      '1-dashboard-ar', '17-commands-shipments-create-ar', '45-operate-shipments-ar',
      '50-operations-pickups-requests-ar', '51-operations-pickups-waves-ar', '53-operations-routes-ar',
      '55-operations-shipment-amend-cancel-ar', '62-resources-shipments-new-ar',
    ]);
  });

  test('admits all 16 PNG and JSON pairs bound to the checkout', () => {
    expected.forEach(item => write(item));
    expect(verifyCaptures(root, sha).map(({ name }) => name)).toEqual(expected.map(({ name }) => name));
  });

  test('rejects a missing pair, a stray diagnostic, a foreign commit or an unpainted mask', () => {
    const [first, ...rest] = expected;
    rest.forEach(item => write(item));
    mkdirSync(join(root, first.locale), { recursive: true });
    expect(() => verifyCaptures(root, sha)).toThrow('MISSING ' + first.name + '.png');

    const dir = write(first);
    writeFileSync(join(dir, first.name + '-not-in-view.json'), '{}');
    expect(() => verifyCaptures(root, sha)).toThrow('UNEXPECTED_FILE ' + first.name + '-not-in-view.json');
    rmSync(join(dir, first.name + '-not-in-view.json'));

    write(first, { checkoutSha: 'd'.repeat(40) });
    expect(() => verifyCaptures(root, sha)).toThrow('BAD_RECORD ' + first.name);
    write(first, { outcome: 'NOT_IN_VIEW' });
    expect(() => verifyCaptures(root, sha)).toThrow('BAD_RECORD ' + first.name);
    write(first, { maskBoxes: [{ ...box, y: 18 }] });
    expect(() => verifyCaptures(root, sha)).toThrow('MASK_NOT_PAINTED ' + first.name);

    write(first);
    const copy = join(root, first.locale, 'retry');
    mkdirSync(copy);
    writeFileSync(join(copy, first.name + '.png'), png(viewport, [box]));
    expect(() => verifyCaptures(root, sha)).toThrow('DUPLICATE ' + first.name + '.png');
    rmSync(copy, { recursive: true });

    expect(verifyCaptures(root, sha)).toHaveLength(16);
    expect(() => verifyCaptures(root, '')).toThrow('BAD_CHECKOUT_SHA');
    expect(readdirSync(root).sort()).toEqual(['ar', 'en']);
  });

  // Run 49941752899: Playwright copied each attachment to `attachments/<name>-<sha1 of path>.png`.
  // Copies under the fixed helper names are not rotation files; a numbered copy still blocks.
  test('ignores Playwright attachment copies under fixed names and rejects numbered copies', () => {
    expected.forEach(item => write(item));
    const first = expected.find(item => item.name === '50-operations-pickups-requests-en');
    const attachments = join(root, first.locale, 'console-test-' + first.capture, 'attachments');
    mkdirSync(attachments);
    const hash = 'fd4b7867644aaff456b53bcbbbb14291face0260';
    writeFileSync(join(attachments, 'route-evidence-image-' + hash + '.png'), png(viewport, [box]));
    writeFileSync(join(attachments, 'route-evidence-record-' + hash + '.json'), '{}');
    expect(verifyCaptures(root, sha)).toHaveLength(16);

    writeFileSync(join(attachments, first.name + '-' + hash + '.png'), png(viewport, [box]));
    expect(() => verifyCaptures(root, sha)).toThrow('UNEXPECTED_FILE ' + first.name + '-' + hash + '.png');
    expect(readdirSync(root).sort()).toEqual(['ar', 'en']);
  });
});
