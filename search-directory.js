'use strict';
const fs = require('node:fs');
const { isUtf8 } = require('node:buffer');

let snapshot;
const linux = process.platform === 'linux' && require('node:os').endianness() === 'LE';
if ((linux || process.platform === 'darwin') && process.env.ATLAS_SEARCH_METADATA !== 'portable') {
  try { snapshot = require('./native/build/' + (linux ? 'linux-' : '') + process.arch + '/search-dir.node'); }
  catch (error) {
    if (!['MODULE_NOT_FOUND', 'ERR_DLOPEN_FAILED'].includes(error.code)) throw error;
  }
}

const order = new Intl.Collator('zh-CN', { numeric: true });
const fileKind = { isFile: () => true, isDirectory: () => false, isSymbolicLink: () => false };
const dirKind = { isFile: () => false, isDirectory: () => true, isSymbolicLink: () => false };
const catalog = new Map();
const maxBytes = 8 * 1024 * 1024;
let bytes = 0;

function millis(buf, pos) {
  return Number(buf.readBigInt64LE(pos)) * 1000 + Number(buf.readBigInt64LE(pos + 8)) / 1e6;
}

// Darwin attr lists pack fields at 4-byte boundaries in attribute-bit order.
// Returned attribute masks are authoritative even with FSOPT_PACK_INVAL_ATTRS.
function decode(buf) {
  const entries = [];
  for (let pos = 0; pos < buf.length;) {
    if (buf.length - pos < 40) return null;
    const length = buf.readUInt32LE(pos);
    if (length < 40 || length > buf.length - pos) return null;
    const mask = buf.readUInt32LE(pos + 4);
    if ((mask & 9) !== 9) return null; // name and vnode type required
    const kind = buf.readUInt32LE(pos + 36);
    if (kind === 1 || kind === 2) {
      const fixed = kind === 1 ? 88 : 80;
      if (length < fixed) return null;
      const start = 24 + buf.readInt32LE(pos + 24);
      const size = buf.readUInt32LE(pos + 28);
      if (start < fixed || size < 2 || size > length - start || buf[pos + start + size - 1] !== 0) return null;
      const nameBytes = buf.subarray(pos + start, pos + start + size - 1);
      if (!isUtf8(nameBytes) || nameBytes.includes(0) || nameBytes.includes(47)) return null;
      const name = nameBytes.toString();
      if (!name.startsWith('.')) {
        const entry = Object.create(kind === 1 ? fileKind : dirKind);
        entry.name = name;
        if (kind === 1) {
          if ((mask & 0x02000c02) !== 0x02000c02 || !(buf.readUInt32LE(pos + 16) & 0x200)) return null;
          entry.dev = buf.readUInt32LE(pos + 32);
          entry.ino = Number(buf.readBigUInt64LE(pos + 72));
          entry.size = Number(buf.readBigInt64LE(pos + 80));
          entry.mtimeMs = millis(buf, pos + 40);
          entry.ctimeMs = millis(buf, pos + 56);
        }
        entries.push(entry);
      }
    }
    pos += length;
  }
  return entries;
}

function decodeLinux(buf) {
  const entries = [];
  let pos = 0;
  while (pos < buf.length) {
    if (buf.length - pos < 3) return null;
    const length = buf.readUInt16LE(pos);
    const directory = buf[pos + 2];
    pos += 3;
    if (!length || directory > 1 || buf.length - pos < length + (directory ? 0 : 40)) return null;
    const entry = Object.create(directory ? dirKind : fileKind);
    if (!directory) {
      entry.dev = buf.readDoubleLE(pos);
      entry.ino = buf.readDoubleLE(pos + 8);
      entry.size = buf.readDoubleLE(pos + 16);
      entry.mtimeMs = buf.readDoubleLE(pos + 24);
      entry.ctimeMs = buf.readDoubleLE(pos + 32);
      pos += 40;
    }
    const name = buf.subarray(pos, pos + length);
    if (!isUtf8(name)) return null;
    entry.name = name.toString();
    entries.push(entry);
    pos += length;
  }
  return entries;
}

function directoryEntries(dir, metadata) {
  if (metadata && snapshot) {
    const raw = snapshot(dir);
    if (raw) {
      const previous = catalog.get(dir);
      if (previous?.raw.equals(raw)) return previous.entries;
      const entries = linux ? decodeLinux(raw) : decode(raw);
      if (entries) {
        // Match scandir byte order for locale-equivalent names.
        entries.sort((a, b) => order.compare(a.name, b.name) || Buffer.compare(Buffer.from(a.name), Buffer.from(b.name)));
        if (previous) { catalog.delete(dir); bytes -= previous.cost; }
        const cost = raw.length + entries.length * 256 + dir.length * 2 + 128;
        if (cost <= maxBytes) {
          while (bytes + cost > maxBytes) {
            const oldest = catalog.keys().next().value;
            bytes -= catalog.get(oldest).cost;
            catalog.delete(oldest);
          }
          catalog.set(dir, { raw, entries, cost });
          bytes += cost;
        }
        return entries;
      }
    }
  }
  return fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => order.compare(a.name, b.name));
}
module.exports = directoryEntries;
