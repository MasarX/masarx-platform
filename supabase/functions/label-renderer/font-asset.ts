import { inflateSync } from "node:zlib";

const truetype = 0x00010000;
const appleTruetype = 0x74727565; // true
const woff = 0x774f4646;
const maxDecodedFontBytes = 16 * 1024 * 1024;

function isTrueType(signature: number) {
  return signature === truetype || signature === appleTruetype;
}

// WOFF 1 wraps the original font tables. FontFile2 needs a TrueType program,
// so reconstruct its SFNT directory and tables before embedding the whole font.
// https://www.w3.org/TR/WOFF/#WOFFHeader
function unwrapWoff(data: Uint8Array, source: DataView) {
  const tableCount = source.getUint16(12);
  const fontSize = source.getUint32(16);
  const directoryEnd = 44 + 20 * tableCount;
  const firstTable = 12 + 16 * tableCount;
  if (tableCount === 0 || tableCount >= 4096 || directoryEnd > data.length ||
      fontSize < firstTable || fontSize % 4 !== 0 || fontSize > maxDecodedFontBytes ||
      source.getUint32(8) !== data.length) {
    throw new Error("Invalid WOFF font directory");
  }

  const bytes = new Uint8Array(fontSize);
  const font = new DataView(bytes.buffer);
  const entrySelector = Math.floor(Math.log2(tableCount));
  const searchRange = 16 * 2 ** entrySelector;
  font.setUint32(0, source.getUint32(4));
  font.setUint16(4, tableCount);
  font.setUint16(6, searchRange);
  font.setUint16(8, entrySelector);
  font.setUint16(10, 16 * tableCount - searchRange);

  let offset = firstTable;
  let checksumAdjustment = 0;
  for (let i = 0; i < tableCount; i++) {
    const entry = 44 + i * 20;
    const tag = source.getUint32(entry);
    const start = source.getUint32(entry + 4);
    const compressedSize = source.getUint32(entry + 8);
    const size = source.getUint32(entry + 12);
    const paddedSize = Math.ceil(size / 4) * 4;
    if (start < directoryEnd || start + compressedSize > data.length ||
        compressedSize > size || offset + paddedSize > bytes.length) {
      throw new Error("Invalid WOFF font table");
    }

    const input = data.subarray(start, start + compressedSize);
    const table = compressedSize < size ? inflateSync(input, { maxOutputLength: size }) : input;
    if (table.length !== size) throw new Error("Invalid WOFF font table size");
    bytes.set(table, offset);

    const record = 12 + i * 16;
    font.setUint32(record, tag);
    font.setUint32(record + 4, source.getUint32(entry + 16));
    font.setUint32(record + 8, offset);
    font.setUint32(record + 12, size);
    if (tag === 0x68656164 && size >= 12) checksumAdjustment = offset + 8; // head
    offset += paddedSize;
  }

  if (!checksumAdjustment || offset !== bytes.length) throw new Error("Invalid WOFF font size");
  font.setUint32(checksumAdjustment, 0);
  let checksum = 0;
  for (let i = 0; i < bytes.length; i += 4) {
    checksum = (checksum + font.getUint32(i)) >>> 0;
  }
  font.setUint32(checksumAdjustment, (0xb1b0afba - checksum) >>> 0);
  return bytes;
}

export function preparePdfFont(bytes: Uint8Array): { bytes: Uint8Array; subset: boolean } {
  const source = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const signature = source.getUint32(0);
  if (isTrueType(signature)) return { bytes, subset: false };
  if (signature === woff && isTrueType(source.getUint32(4))) {
    return { bytes: unwrapWoff(bytes, source), subset: false };
  }
  // Leave other formats on the current fontkit adapter's conversion path.
  return { bytes, subset: true };
}
