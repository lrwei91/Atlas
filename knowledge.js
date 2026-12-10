'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { queryBits } = require('./note-cache');
const directoryEntries = require('./search-directory');
const safeResolve = require('./safe-path');
// A short result may outlive its cached source. Copy UTF-16 units, including
// lone surrogates at the existing 160-unit truncation boundary.
const copyText = text => Buffer.from(text, 'utf16le').toString('utf16le');

// The web API and MCP use the same parser, cache and keyword-search semantics.
module.exports = function createKnowledge(vault, { roots = ['*'], noteCache = require('./note-cache')(), maxReadBytes = Infinity } = {}) {
  vault = fs.realpathSync(vault);
  const notes = path.join(vault, 'notes');
  const documents = require('./documents')(vault, safeResolve, noteCache);
  for (const root of roots) {
    if (root !== '*' && (typeof root !== 'string' || !root || root.includes('\\') || path.posix.normalize(root) !== root || root.split('/').some(part => !part || part.startsWith('.')) || path.isAbsolute(root))) throw Error('Invalid note root');
  }
  const inScope = rel => roots.some(root => root === '*' || rel === root || rel.startsWith(root + '/'));
  function resolveNote(rel) {
    if (typeof rel !== 'string' || rel.includes('\\') || path.isAbsolute(rel) || rel.split('/').some(part => !part || part.startsWith('.')) || !inScope(rel)) return null;
    const full = safeResolve(notes, rel);
    if (!full || !inScope(path.relative(notes, full).split(path.sep).join('/'))) return null;
    return full;
  }
  function* files(directory = '', metadata = false) {
    const prefix = directory && directory.replace(/\/$/, '') + '/';
    let base;
    try { base = fs.realpathSync(notes); } catch { return; }
    function* scan(dir, relDir) {
      let entries;
      try {
        // Reject redirected subdirectories even if the tree changes during a scan.
        if (fs.realpathSync(dir) !== dir) return;
        // Above a restricted root only its named descendants need a stat.
        entries = directoryEntries(dir, metadata && inScope(relDir));
      } catch { return; }
      for (const entry of entries) {
        if (entry.name.startsWith('.') || entry.isSymbolicLink()) continue;
        const rel = relDir ? relDir + '/' + entry.name : entry.name;
        if (prefix && rel !== directory && !rel.startsWith(prefix) && !(entry.isDirectory() && prefix.startsWith(rel + '/'))) continue;
        const file = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (inScope(rel) || roots.some(root => root.startsWith(rel + '/'))) yield* scan(file, rel);
        } else if (entry.isFile() && /\.md$/i.test(entry.name) && inScope(rel)) {
          yield { rel, file, dir: relDir, base, st: entry.ino === undefined ? null : entry };
        }
      }
    }
    yield* scan(base, '');
  }

  function list(directory) {
    return Array.from(files(directory), item => item.rel);
  }
  function read(rel) {
    const full = resolveNote(rel);
    if (!full) return null;
    const st = fs.statSync(full);
    if (!st.isFile() || !/\.md$/i.test(full)) return null;
    if (st.size > maxReadBytes) throw Error('Document exceeds read size limit');
    const doc = documents.read(rel);
    if (!doc) return null;
    for (const [href, link] of Object.entries(doc.links)) {
      if (link.type === 'document' && !resolveNote(link.path)) delete doc.links[href];
      if (link.type === 'asset' && link.path.startsWith('notes/') && !resolveNote(link.path.slice(6))) delete doc.links[href];
    }
    for (const [source, asset] of Object.entries(doc.assets)) if (asset.startsWith('notes/') && !resolveNote(asset.slice(6))) delete doc.assets[source];
    return doc;
  }
  function preview(entry, terms) {
    const { lower, searchContent } = entry;
    const positions = [];
    for (const term of terms) {
      const at = lower.indexOf(term);
      if (at < 0) return null;
      positions.push(at);
    }

    const snippets = [];
    function append(line) {
      const text = line.trim();
      if (text) snippets.push(copyText(text.length > 160 ? text.slice(0, 160) + '…' : text));
    }
    if (lower.length === searchContent.length) {
      // Jump to matching lines; do not lowercase hundreds of unrelated lines
      // to discover that a heading was the only occurrence.
      while (snippets.length < 3) {
        let first = lower.length;
        for (const at of positions) if (at >= 0 && at < first) first = at;
        if (first === lower.length) break;
        const start = lower.lastIndexOf('\n', first) + 1;
        const end = lower.indexOf('\n', first);
        append(searchContent.slice(start, end < 0 ? undefined : end));
        if (end < 0 || snippets.length === 3) break;
        for (let i = 0; i < terms.length; i++) {
          if (positions[i] >= 0 && positions[i] <= end) positions[i] = lower.indexOf(terms[i], end + 1);
        }
      }
    } else {
      // A lowercase mapping such as İ -> i + combining dot shifts offsets.
      for (const [line] of searchContent.matchAll(/[^\n]+/g)) {
        const folded = line.toLowerCase();
        if (terms.some(term => folded.includes(term))) append(line);
        if (snippets.length === 3) break;
      }
    }
    const heading = entry.searchContent.match(/^#\s+(.+)$/m)?.[1];
    return { heading: heading === undefined ? undefined : copyText(heading.trim().slice(0, 80)), snippets };
  }

  // For case-invariant terms the UTF-8 bytes identify exactly the same
  // lines as String#indexOf, including in text with malformed UTF-8 elsewhere.
  function bytePreview(entry, needles, prefix) {
    const { raw } = entry;
    // Closely related queries often share their first two characters. Keep
    // a bounded set of candidate offsets, including a proven empty set.
    let anchor = entry.anchor;
    if (!anchor || !prefix.equals(anchor.prefix)) {
      // A missing byte proves the whole term is absent. memchr scans a
      // single byte much faster than searching for a UTF-8 substring.
      for (let i = prefix.length - 1; i >= 0; i--) {
        if (!raw.includes(prefix[i])) {
          entry.anchor = { prefix, offsets: [] };
          return null;
        }
      }
      anchor = entry.anchor = { prefix };
    } else if (anchor.offsets === undefined) {
      const offsets = [];
      for (let pos = raw.indexOf(prefix); pos >= 0 && offsets.length <= 8; pos = raw.indexOf(prefix, pos + 1)) {
        offsets.push(pos);
      }
      anchor = entry.anchor = { prefix, offsets: offsets.length <= 8 ? offsets : null };
    }
    function locate(i, from) {
      if (i === 0 && anchor.offsets) {
        const term = needles[i];
        for (const pos of anchor.offsets) {
          if (pos >= from && pos + term.length <= raw.length &&
              raw.compare(term, 0, term.length, pos, pos + term.length) === 0) return pos;
        }
        return -1;
      }
      return raw.indexOf(needles[i], from);
    }
    const positions = needles.map((_, i) => locate(i, 0));
    if (positions.includes(-1)) return null;
    let heading;
    if (raw.includes(35)) {
      const end = raw.indexOf(10);
      const first = raw.toString('utf8', 0, end < 0 ? raw.length : end);
      // Irregular/multiline headings need the complete Markdown heading rule.
      if (!/^#[^\S\r\n\u2028\u2029]+\S/.test(first)) return undefined;
      heading = copyText(first.match(/^#\s+(.+)$/m)[1].trim().slice(0, 80));
    }
    const snippets = [];
    while (snippets.length < 3) {
      let first = raw.length;
      for (const at of positions) if (at >= 0 && at < first) first = at;
      if (first === raw.length) break;
      const from = first ? raw.lastIndexOf(10, first - 1) + 1 : 0;
      const end = raw.indexOf(10, first);
      const line = raw.toString('utf8', from, end < 0 ? raw.length : end).trim();
      snippets.push(copyText(line.length > 160 ? line.slice(0, 160) + '…' : line));
      if (end < 0 || snippets.length === 3) break;
      for (let i = 0; i < positions.length; i++) {
        if (positions[i] >= 0 && positions[i] <= end) positions[i] = locate(i, end + 1);
      }
    }
    return { heading, snippets };
  }

  function prepareQuery(q) {
    const terms = [...new Set(q.toLowerCase().split(/\s+/).filter(Boolean))];
    // In these ranges Unicode lowercasing neither creates nor changes a term.
    const byteTerms = terms.every(t => /^[\u0021-\u0040\u005b-\u0060\u007b-\u007e\u3040-\u30ff\u3400-\u9fff\uac00-\ud7a3]+$/.test(t)) ? terms.map(t => Buffer.from(t)) : null;
    const prefix = byteTerms && terms.length ? Buffer.from(terms[0].slice(0, 2)) : null;
    return { terms, byteTerms, prefix, query: terms.join(' '), bits: queryBits(terms), hits: [] };
  }

  function* liveFiles() {
    for (const item of files('', true)) {
      if (item.rel.includes('\\')) continue;
      if (item.base !== notes && !inScope(path.relative(notes, item.file).split(path.sep).join('/'))) continue;
      try { item.st ??= fs.lstatSync(item.file, { throwIfNoEntry: false }); } catch { continue; }
      if (!item.st?.isFile() || item.st.size > maxReadBytes) continue;
      item.entry = noteCache.peekSearch?.(item.file, item.st);
      yield item;
    }
  }

  function matchFile(item, { terms, byteTerms, prefix, query, bits }) {
    const { rel, file, dir, base, st } = item;
    let entry = item.entry;
    let result;
    if (entry?.query === query) {
      result = entry.preview;
    } else {
      if (entry?.bits && bits.some(bit => !(entry.bits[bit >>> 5] & (1 << (bit & 31))))) return null;
      if (entry?.lower === undefined && !entry?.raw) {
        // Enumeration already verified this root and its scope. Check the
        // complete path again before reading; keep symlinked-root semantics.
        const resolved = base === notes ? fs.realpathSync(file) : resolveNote(rel);
        if (resolved !== file) return null;
        entry = item.entry = (noteCache.readSearch || noteCache.read)(file, st, byteTerms);
        if (!entry) return null;
      }
      if (entry.raw && byteTerms) result = bytePreview(entry, byteTerms, prefix);
      if (result === undefined) {
        if (entry.raw) entry = item.entry = noteCache.readSearch(file, st);
        result = preview(entry, terms);
      }
      noteCache.rememberPreview?.(entry, query, result);
    }
    if (!result) return null;
    const title = result.heading ?? path.basename(file, '.md').trim().slice(0, 80);
    return { relPath: rel, title, mtime: st.mtimeMs, dir, snippets: [...result.snippets] };
  }

  const newestFirst = (a, b) => b.mtime - a.mtime;
  function collect(item, request) {
    try {
      const hit = matchFile(item, request);
      if (hit) request.hits.push(hit);
    } catch (error) {
      if (!error.code) throw error;
    }
  }

  function search(q) {
    const request = prepareQuery(q);
    if (request.terms.length) for (const item of liveFiles()) collect(item, request);
    return request.hits.sort(newestFirst);
  }

  // Only requests queued BEFORE enumeration starts share the same traversal.
  // Later requests get a fresh pass, even while this batch is yielding.
  let pending;
  async function scanBatch(batch) {
    if (pending === batch) pending = null;
    let active = batch;
    try {
      let deadline = performance.now() + 5;
      function removeCancelled() {
        active = active.filter(request => {
          if (!request.signal?.aborted) return true;
          request.reject(request.signal.reason);
          return false;
        });
      }
      removeCancelled();
      if (active.length) {
        for (const item of liveFiles()) {
          for (const request of active) collect(item, request);
          if (performance.now() >= deadline) {
            await new Promise(resolve => setImmediate(resolve));
            removeCancelled();
            if (!active.length) break;
            deadline = performance.now() + 5;
          }
        }
      }
      for (const request of active) request.resolve(request.hits.sort(newestFirst));
    } catch (error) {
      for (const request of active) request.reject(error);
    }
  }

  async function searchAsync(q, signal) {
    signal?.throwIfAborted();
    const request = prepareQuery(q);
    if (!request.terms.length) return [];
    return new Promise((resolve, reject) => {
      if (!pending || pending.length === 8) {
        const batch = pending = [];
        setImmediate(scanBatch, batch);
      }
      pending.push({ ...request, signal, resolve, reject });
    });
  }
  return { read, search, searchAsync, list, resolveNote, vault, maxReadBytes };
};
