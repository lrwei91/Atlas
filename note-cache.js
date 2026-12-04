'use strict';
const fs = require('node:fs');

const INLINE_IMAGE_RE = /data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/]+={0,2}/gi;

// Always stat before reusing content: external edits, atomic replacements and
// deletions must be visible on the next request. Search text is kept in a
// dedicated lightweight cache (without base64 image payloads) so full-vault
// search never evicts opened documents or thrashes when raw markdown > 64MB.
module.exports = function createNoteCache(maxBytes = 64 * 1024 * 1024, maxSearchBytes = 32 * 1024 * 1024) {
  const entries = new Map();
  const searchEntries = new Map();
  let bytes = 0;
  let searchBytes = 0;

  function fileKey(st) {
    return [st.dev, st.ino, st.size, st.mtimeMs, st.ctimeMs].join(':');
  }
  function remove(file) {
    const entry = entries.get(file);
    if (entry) { bytes -= entry.bytes; entries.delete(file); }
  }
  function removeSearch(file) {
    const entry = searchEntries.get(file);
    if (entry) { searchBytes -= entry.bytes; searchEntries.delete(file); }
  }
  function storeSearch(file, key, searchContent) {
    removeSearch(file);
    const lower = searchContent.toLowerCase();
    const entryBytes = (searchContent.length + lower.length) * 2;
    const entry = { key, searchContent, lower, bytes: entryBytes };
    if (entryBytes <= maxSearchBytes) {
      while (searchBytes + entryBytes > maxSearchBytes && searchEntries.size) {
        removeSearch(searchEntries.keys().next().value);
      }
      searchEntries.set(file, entry);
      searchBytes += entryBytes;
    }
    return entry;
  }

  function read(file, st = fs.statSync(file)) {
    const key = fileKey(st);
    const hit = entries.get(file);
    if (hit?.key === key) {
      entries.delete(file); entries.set(file, hit);
      return hit;
    }
    remove(file);
    const content = fs.readFileSync(file, 'utf8');
    // Image bytes are not searchable prose. Keep metadata and attachment names.
    const searchContent = content.replace(INLINE_IMAGE_RE, '[图片]');
    const entry = { key, content, searchContent, bytes: (content.length + (searchContent === content ? 0 : searchContent.length)) * 2 };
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

  function readSearch(file, st = fs.statSync(file)) {
    const key = fileKey(st);
    const hit = searchEntries.get(file);
    if (hit?.key === key) {
      searchEntries.delete(file); searchEntries.set(file, hit);
      return hit;
    }
    const fullHit = entries.get(file);
    if (fullHit?.key === key) {
      return storeSearch(file, key, fullHit.searchContent);
    }
    const content = fs.readFileSync(file, 'utf8');
    const searchContent = content.replace(INLINE_IMAGE_RE, '[图片]');
    return storeSearch(file, key, searchContent);
  }

  function prune(liveFiles) {
    for (const file of entries.keys()) if (!liveFiles.has(file)) remove(file);
    for (const file of searchEntries.keys()) if (!liveFiles.has(file)) removeSearch(file);
  }
  return { read, readSearch, prune };
};
