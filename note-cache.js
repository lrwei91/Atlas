'use strict';
const fs = require('node:fs');
const { StringDecoder } = require('node:string_decoder');

const INLINE_IMAGE_RE = /data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/]+={0,2}/gi;

// The marker is ASCII even with /i. Probe its suffix before allocating a
// Latin-1 view. RegExp offsets in that view are exact byte offsets.
function hasImageMarker(buf) {
  // "64," is case-independent and rare even in markup and source code.
  for (let i = buf.indexOf('64,'); i !== -1; i = buf.indexOf('64,', i + 3)) {
    if (i >= 5 && buf[i - 5] === 59 && (buf[i - 4] | 32) === 98 &&
        (buf[i - 3] | 32) === 97 && (buf[i - 2] | 32) === 115 &&
        (buf[i - 1] | 32) === 101) return true;
  }
  return false;
}

function decodeSearchBytes(buf) {
  if (!hasImageMarker(buf)) return buf.toString();
  const parts = [];
  let start = 0;
  for (const match of buf.toString('latin1').matchAll(INLINE_IMAGE_RE)) {
    parts.push(buf.toString('utf8', start, match.index), '[图片]');
    start = match.index + match[0].length;
  }
  parts.push(buf.toString('utf8', start));
  return parts.join('');
}

// A 2048-bit signature of adjacent UTF-16 units. Collisions can only cause
// an extra full-text check. A one-unit query always falls through.
function pairBit(a, b) {
  const hash = Math.imul(a, 0x9e3779b1) ^ Math.imul(b, 0x85ebca6b);
  return (hash ^ (hash >>> 16)) & 2047;
}

function searchBits(text) {
  const bits = new Uint32Array(64);
  for (let i = 1; i < text.length; i++) {
    const bit = pairBit(text.charCodeAt(i - 1), text.charCodeAt(i));
    bits[bit >>> 5] |= 1 << (bit & 31);
  }
  return bits;
}

function queryBits(terms) {
  const bits = new Set();
  for (const term of terms) {
    for (let i = 1; i < term.length; i++) bits.add(pairBit(term.charCodeAt(i - 1), term.charCodeAt(i)));
  }
  return [...bits];
}

// Always stat before reusing content: external edits, atomic replacements and
// deletions must be visible on the next request. Search text is kept in a
// dedicated lightweight cache (without base64 image payloads) so full-vault
// search never evicts opened documents or thrashes when raw markdown > 64MB.
module.exports = function createNoteCache(maxBytes = 64 * 1024 * 1024, maxSearchBytes = 32 * 1024 * 1024) {
  const entries = new Map();
  const searchEntries = new Map();
  // Fixed-size summaries survive text LRU eviction. Bound both tiers, including
  // previews (three snippets, title and at most 512 UTF-16 units of query).
  const summaries = new Map();
  const maxSummaries = Math.min(4096, Math.floor(maxSearchBytes / 4096));
  let bytes = 0;
  let searchBytes = 0;

  // Compare native stat fields directly. Formatting two timestamps and an
  // inode as a string for every unchanged file dominated cache lookup.
  function sameVersion(a, b) {
    return a && a.dev === b.dev && a.ino === b.ino && a.size === b.size &&
      a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
  }
  let scratch;
  function readBytes(fd, size) {
    scratch ??= Buffer.allocUnsafe(128 * 1024);
    let remaining = size, decoder, parts;
    while (remaining > 0) {
      const count = fs.readSync(fd, scratch, 0, Math.min(remaining, scratch.length), null);
      if (!count) return null;
      remaining -= count;
      if (!remaining && !decoder) return scratch.toString('utf8', 0, count);
      decoder ??= new StringDecoder('utf8');
      parts ??= [];
      parts.push(decoder.write(scratch.subarray(0, count)));
    }
    if (!decoder) return '';
    parts.push(decoder.end());
    return parts.join('');
  }
  function readCurrent(file, st, raw = false) {
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      // Pin the opened inode and size; never cache a partial concurrent edit.
      const opened = fs.fstatSync(fd);
      if (!opened.isFile() || !sameVersion(opened, st)) return null;
      let text;
      if (raw) {
        text = Buffer.allocUnsafeSlow(st.size);
        for (let offset = 0; offset < text.length;) {
          const count = fs.readSync(fd, text, offset, text.length - offset, null);
          if (!count) return null;
          offset += count;
        }
      } else {
        text = readBytes(fd, st.size);
      }
      return sameVersion(fs.fstatSync(fd), st) ? text : null;
    } finally { fs.closeSync(fd); }
  }
  function remove(file) {
    const entry = entries.get(file);
    if (entry) { bytes -= entry.bytes; entries.delete(file); }
  }
  function removeSearch(file) {
    const entry = searchEntries.get(file);
    if (entry) { searchBytes -= entry.bytes; searchEntries.delete(file); }
  }
  function rememberSummary(file, entry) {
    if (!maxSummaries) return;
    let summary = summaries.get(file);
    if (!sameVersion(summary?.st, entry.st)) {
      // Avoid an additional full pass over a single very large uncached note.
      const bits = !entry.raw && entry.lower.length <= 1024 * 1024 ? searchBits(entry.lower) : null;
      summary = { st: entry.st, bits };
    }
    summary.query = entry.query;
    summary.preview = entry.preview;
    summaries.delete(file);
    if (summaries.size >= maxSummaries) summaries.delete(summaries.keys().next().value);
    summaries.set(file, summary);
    return summary;
  }

  function rememberPreview(entry, query, result) {
    if (query.length > 512) return;
    const memo = entry.memo || entry;
    memo.query = query;
    memo.preview = result;
  }

  function storeSearch(file, st, searchContent, available = Infinity) {
    const lower = searchContent.toLowerCase();
    const entryBytes = 3072 + (searchContent.length + lower.length) * 2;
    if (entryBytes > available) return;
    removeSearch(file);
    const entry = { st, searchContent, lower, bytes: entryBytes };
    if (entryBytes <= maxSearchBytes) {
      while (searchBytes + entryBytes > maxSearchBytes && searchEntries.size) {
        const oldest = searchEntries.keys().next().value;
        rememberSummary(oldest, searchEntries.get(oldest));
        removeSearch(oldest);
      }
      searchEntries.set(file, entry);
      searchBytes += entryBytes;
    } else {
      entry.memo = rememberSummary(file, entry);
    }
    return entry;
  }

  function read(file, st = fs.statSync(file)) {
    const hit = entries.get(file);
    if (sameVersion(hit?.st, st)) {
      entries.delete(file); entries.set(file, hit);
      return hit;
    }
    remove(file);
    const content = fs.readFileSync(file, 'utf8');
    // Image bytes are not searchable prose. Keep metadata and attachment names.
    const searchContent = content.replace(INLINE_IMAGE_RE, '[图片]');
    const entry = { st, content, searchContent, bytes: (content.length + (searchContent === content ? 0 : searchContent.length)) * 2 };
    let lower;
    Object.defineProperty(entry, 'lower', { get() {
      if (lower !== undefined) return lower;
      const value = searchContent.toLowerCase(), cost = value.length * 2;
      if (entries.get(file) === entry && entry.bytes + cost <= maxBytes) {
        while (bytes + cost > maxBytes) remove(entries.keys().next().value);
        lower = value; entry.bytes += cost; bytes += cost;
      }
      return value;
    } });
    if (entry.bytes <= maxBytes) {
      while (bytes + entry.bytes > maxBytes) remove(entries.keys().next().value);
      entries.set(file, entry); bytes += entry.bytes;
    }
    return entry;
  }

  function peekSearch(file, st) {
    const hit = searchEntries.get(file);
    if (sameVersion(hit?.st, st)) {
      searchEntries.delete(file); searchEntries.set(file, hit);
      return hit;
    }
    const summary = summaries.get(file);
    return sameVersion(summary?.st, st) ? summary : null;
  }

  function readSearch(file, st = fs.statSync(file), byteTerms = null) {
    const hit = peekSearch(file, st);
    if (hit?.lower !== undefined || (hit?.raw && byteTerms)) return hit;
    if (hit?.raw) return storeSearch(file, st, hit.raw.toString());
    const fullHit = entries.get(file);
    if (sameVersion(fullHit?.st, st)) {
      return storeSearch(file, st, fullHit.searchContent);
    }
    // Owned bytes fit in the same bounded LRU. A later case-folded query
    // promotes them to text without opening the file again.
    const cost = 3072 + st.size;
    const defer = byteTerms && st.size >= 16384 && cost <= maxSearchBytes - searchBytes;
    if (st.size <= 16 * 1024 * 1024 && (defer || st.size >= 128 * 1024)) {
      const raw = readCurrent(file, st, true);
      if (raw === null) return null;
      if (defer && !hasImageMarker(raw)) {
        const entry = { st, raw, bytes: cost };
        removeSearch(file);
        searchEntries.set(file, entry);
        searchBytes += cost;
        return entry;
      }
      return storeSearch(file, st, decodeSearchBytes(raw));
    }
    const content = readCurrent(file, st);
    if (content === null) return null;
    const searchContent = content.replace(INLINE_IMAGE_RE, '[图片]');
    return storeSearch(file, st, searchContent);
  }

  // Card metadata already required this read. Use only spare search-cache
  // space, without evicting working documents or duplicating a large payload.
  function primeSearch(file, st, content) {
    const hit = searchEntries.get(file);
    const available = maxSearchBytes - searchBytes + (hit?.bytes || 0);
    if (sameVersion(hit?.st, st) || 3072 + content.length * 4 > available) return;
    storeSearch(file, st, content.replace(INLINE_IMAGE_RE, '[图片]'), available);
  }

  function prune(liveFiles) {
    for (const file of entries.keys()) if (!liveFiles.has(file)) remove(file);
    for (const file of searchEntries.keys()) if (!liveFiles.has(file)) removeSearch(file);
    for (const file of summaries.keys()) if (!liveFiles.has(file)) summaries.delete(file);
  }
  return { read, readCurrent, readSearch, peekSearch, primeSearch, rememberPreview, prune };
};

module.exports.queryBits = queryBits;
