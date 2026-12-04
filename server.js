/*
 * Atlas 知识库工作台 — 本地服务器（读为主，Markdown 支持在线编辑与安全删除）
 * 数据源：本机知识库主目录（iCloud Drive 同步目录），零依赖 Node.js
 * API:
 *   GET  /                  前端页面
 *   GET  /api/tree          分类目录树（notes/）
 *   GET  /api/cards?dir=    文档卡片列表（默认全部，按修改时间倒序）
 *   GET  /api/doc?path=     单篇文档原文（相对 notes/）
 *   PUT  /api/doc?path=     保存 Markdown 原文（原子写入，限 .md）
 *   DELETE /api/doc?path=   移入库内 .trash/（保留目录结构，可恢复）
 *   GET  /api/search?q=     全文检索（返回命中片段）
 *   GET  /files/*           静态资源（notes/ 及 resources/，防路径穿越）
 */
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const auth = require('./auth');
const shares = require('./shares');
let shareQueue = Promise.resolve();
function shareMutation(work) { const result = shareQueue.then(work); shareQueue = result.catch(() => {}); return result; }
async function revokeShare(rel) { shares.revoke(rel); }
const demo = require('./demo-vault');
const readBody = require('./request-body');
const versionOf = require('./document-version');
const reader = require('./public/reader');
const responses = require('./response-cache');
const imageSize = require('./image-size');
const textCount = require('./text-count');
const safeResolve = require('./safe-path');

const VAULT = path.resolve(process.env.ATLAS_VAULT || '/Users/lrwei91/Library/Mobile Documents/com~apple~CloudDocs/知识库');
const NOTES = path.join(VAULT, 'notes');
const PUBLIC_DIR = path.join(__dirname, 'public');
const PORT = Number(process.env.PORT || 4317);
const noteCache = require('./note-cache')();
const documents = require('./documents')(VAULT, safeResolve, noteCache);
const knowledge = require('./knowledge')(VAULT, { noteCache });

const IGNORE_FILES = new Set(['.DS_Store', '.obsidian', '.trash']);
const EXCLUDED_CARD_PATHS = new Set(['00-notes-index.md']);
const MIME = {
  '.md': 'text/markdown; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.avif': 'image/avif', '.bmp': 'image/bmp', '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml',
  '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.webm': 'video/webm', '.ogv': 'video/ogg', '.mov': 'video/quicktime',
  '.pdf': 'application/pdf', '.sh': 'text/plain; charset=utf-8',
  '.yml': 'text/plain; charset=utf-8', '.yaml': 'text/plain; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
};

/* ---------- 工具 ---------- */

function statOrNull(p) {
  try { return fs.statSync(p); } catch { return null; }
}

/* 解析「即将创建」的路径：目标文件尚不存在，realpathSync 会失败，
   因此只校验 base 的realpath 与父目录的 realpath，并拒绝隐藏段与穿越。 */
function safeResolveForCreate(base, rel) {
  const resolved = path.resolve(base, rel);
  if (resolved !== base && !resolved.startsWith(base + path.sep)) return null;
  const dir = path.dirname(resolved);
  let realDir;
  try { realDir = fs.realpathSync(dir); } catch { return null; }   // 父目录必须已存在
  let realBase;
  try { realBase = fs.realpathSync(base); } catch { return null; }
  if (realDir !== realBase && !realDir.startsWith(realBase + path.sep)) return null;
  // 必须用 realDir 计算相对路径：软链目录（如 /var→ /private/var）会让原始 dir 算出大量 '..' 而被误判为穿越
  const rest = path.relative(realBase, realDir);
  if (rest.split(path.sep).some(part => part.startsWith('.'))) return null;
  return path.join(realDir, path.basename(resolved));
}

function excerptFrom(content) {
  const lines = reader.body(content).split('\n');
  let inFence = false;
  for (const raw of lines) {
    const line = raw.trim();
    if (line.startsWith('```')) { inFence = !inFence; continue; }
    if (inFence) continue;
    if (!line || line.startsWith('#') || line.startsWith('---')) continue;
    const text = line
      .replace(/[*_`>~\[\]]/g, '')
      .replace(/^[-+*]\s+/, '');
    if (text.length > 8) {
      return text.length > 110 ? text.slice(0, 110) + '…' : text;
    }
  }
  return '';
}

function walk(dir, cb) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  entries.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN', { numeric: true }));
  for (const e of entries) {
    if (IGNORE_FILES.has(e.name) || e.name.startsWith('.') || e.isSymbolicLink()) continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) walk(full, cb);
    else cb(full);
  }
}

function relToNotes(full) { return path.relative(NOTES, full).split(path.sep).join('/'); }

/* 卡片封面：正文首张有效图片优先；正文完全没有图片时才使用元数据封面。 */
const IMAGE_EXT = /\.(png|jpe?g|gif|webp|avif|bmp|svg)$/i;
const INLINE_IMAGE = /^data:image\/(?:png|jpeg|gif|webp|avif|bmp);base64,[A-Za-z0-9+/]+={0,2}$/i;
const cardMetaCache = new Map();

function fileCacheKey(st) {
  return [st.dev, st.ino, st.size, st.mtimeMs, st.ctimeMs].join(':');
}

function coverCandidatesFrom(content, bodyCandidates) {
  const source = reader.body(content);
  const frontmatter = content.slice(0, content.length - source.length);
  const coverField = frontmatter.match(/^cover:[ \t]*(.*)$/m);
  let explicitCover = coverField?.[1].trim() || '';
  // cover 是单行 YAML 字符串；不把其他元数据或正文同名字段当作封面。
  if (explicitCover.startsWith('"')) {
    const quoted = explicitCover.match(/^"(?:[^"\\]|\\.)*"(?=\s*(?:#.*)?$)/);
    try { explicitCover = quoted ? JSON.parse(quoted[0]) : ''; } catch { explicitCover = ''; }
  } else if (explicitCover.startsWith("'")) {
    const quoted = explicitCover.match(/^'((?:[^']|'')*)'\s*(?:#.*)?$/);
    explicitCover = quoted ? quoted[1].replace(/''/g, "'") : '';
  } else {
    explicitCover = explicitCover.replace(/\s+#.*$/, '').trim();
  }
  // 支持 cover 字段写成 [[路径]] 或 [[路径|别名]]，与正文双链语法一致
  explicitCover = explicitCover.replace(/^!?\[\[([^\]|]+)(?:\|[^\]]*)?\]\]$/, '$1');
  const embeddedCover = frontmatter.match(/!\[[^\]\r\n]*\]\((data:image\/(?:png|jpeg|gif|webp|avif|bmp);base64,[A-Za-z0-9+/]+={0,2})\)/i);
  // Broken original-image references must not silently become generated covers.
  const managedCover = /^resources\/covers\/[a-f0-9]{16}\/[a-f0-9]{64}\.jpg$/.test(explicitCover);
  return (managedCover ? [explicitCover] : bodyCandidates.length ? bodyCandidates : [explicitCover, embeddedCover?.[1]]).filter(Boolean);
}

function coverFrom(content, rel, resolveImage = documents.createImageResolver(), entry = {}) {
  const bodyCandidates = entry.coverSources || (entry.coverSources = documents.coverSources(content));
  const candidates = coverCandidatesFrom(content, bodyCandidates);
  for (const raw of candidates) {
    if (INLINE_IMAGE.test(raw)) return raw;
    if (/^https?:\/\//i.test(raw)) return raw;
    if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(raw) && !/^file:\/\//i.test(raw)) continue;
    const target = resolveImage(raw, rel);
    if (target && IMAGE_EXT.test(target)) return '/files/' + target.split('/').map(encodeURIComponent).join('/');
  }
  return null;
}

// 卡片元数据独立于全文 noteCache 缓存：不含正文和 base64 原图，全库仅占几百 KB，
// 避免全文缓存超过 64MB 时反复 LRU 击穿并重跑全库解析。
function readCardMeta(full, rel, st) {
  const key = fileCacheKey(st);
  const hit = cardMetaCache.get(full);
  if (hit?.key === key) return hit;

  const content = fs.readFileSync(full, 'utf8');
  const body = reader.body(content);
  const { chars, coverSources: bodyCandidates } = textCount.analyze(content, { needCovers: true });
  const rawCandidates = coverCandidatesFrom(content, bodyCandidates);
  const coverCandidates = [];
  for (const raw of rawCandidates) {
    if (INLINE_IMAGE.test(raw)) {
      coverCandidates.push({
        type: 'inline',
        dimensions: imageSize(Buffer.from(raw.split(',')[1], 'base64')),
      });
      break;
    }
    if (/^https?:\/\//i.test(raw)) {
      coverCandidates.push({ type: 'url', value: raw });
      break;
    }
    if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(raw) && !/^file:\/\//i.test(raw)) continue;
    coverCandidates.push({ type: 'file', value: raw });
  }
  const meta = {
    key,
    card: {
      title: ((body.match(/^#\s+(.+)$/m) || [])[1] || path.basename(rel, '.md')).trim().slice(0, 80),
      excerpt: excerptFrom(content),
      chars,
    },
    coverCandidates,
  };
  cardMetaCache.set(full, meta);
  return meta;
}

function cardDetails(meta, rel, resolveImage) {
  // Resolve against live files, so deletion/addition cannot leave a cached fallback in charge.
  for (const candidate of meta.coverCandidates) {
    if (candidate.type === 'inline') {
      return {
        ...meta.card,
        cover: '/api/cover?path=' + encodeURIComponent(rel),
        ...candidate.dimensions,
      };
    }
    if (candidate.type === 'url') {
      return { ...meta.card, cover: candidate.value };
    }
    const target = resolveImage(candidate.value, rel);
    if (target && IMAGE_EXT.test(target)) {
      return { ...meta.card, cover: '/files/' + target.split('/').map(encodeURIComponent).join('/') };
    }
  }
  return { ...meta.card, cover: null };
}

/* ---------- 封面缩略图 ---------- */

// sharp 是可选依赖：缺失或解码失败时回退原图，不影响服务启动。
let sharpLib;
function loadSharp() {
  if (sharpLib === undefined) {
    try {
      sharpLib = require(process.env.ATLAS_SHARP_MODULE || 'sharp');
      sharpLib.concurrency(1);
      sharpLib.cache({ memory: 16, files: 0, items: 50 });
    } catch { sharpLib = null; }
  }
  return sharpLib;
}

const thumbCache = new Map();
let thumbBytes = 0;
const THUMB_MAX_BYTES = 64 * 1024 * 1024;
/// 缩略图落盘目录：内存条目会被 LRU 淘汰，服务重启更是一扫而空，
/// 落盘之后第一次请求也能直接命中文件，省掉 base64 解码与 sharp 缩放。
const THUMB_DIR = path.resolve(process.env.ATLAS_THUMB_DIR || path.join(__dirname, '.local', 'thumbs'));
const THUMB_DISK_MAX_BYTES = 256 * 1024 * 1024;
let thumbWrites = 0;

function thumbDiskPath(key) {
  const digest = crypto.createHash('sha256').update(key).digest('hex');
  return path.join(THUMB_DIR, digest.slice(0, 32) + '.jpg');
}

function cacheThumb(key, body) {
  if (thumbCache.has(key)) thumbBytes -= thumbCache.get(key).body.length;
  thumbCache.delete(key);
  thumbCache.set(key, { body });
  thumbBytes += body.length;
  while (thumbBytes > THUMB_MAX_BYTES && thumbCache.size > 1) {
    const oldest = thumbCache.keys().next().value;
    thumbBytes -= thumbCache.get(oldest).body.length;
    thumbCache.delete(oldest);
  }
}

function pruneThumbDisk() {
  // 磁盘缓存同样有上限；只清理本模块生成的散列文件。
  if (++thumbWrites % 32 !== 1) return;
  const files = fs.readdirSync(THUMB_DIR).filter(n => /^[a-f0-9]{32}\.jpg$/.test(n)).map(name => {
    const file = path.join(THUMB_DIR, name), st = fs.lstatSync(file);
    return { file, st };
  }).filter(x => x.st.isFile()).sort((a, b) => a.st.mtimeMs - b.st.mtimeMs);
  let total = files.reduce((n, x) => n + x.st.size, 0);
  for (const entry of files) {
    if (total <= THUMB_DISK_MAX_BYTES) break;
    fs.unlinkSync(entry.file);
    total -= entry.st.size;
  }
}

function thumbnailWidth(value) {
  if (!/^\d+$/.test(value || '')) return 0;
  const requested = Math.min(1600, Math.max(80, Number(value)));
  return [80, 160, 320, 600, 1000, 1600].find(w => w >= requested);
}

function coverThumbCacheKey(file, st, width) {
  return `v2:${file}@${width}:${st.mtimeMs}:${st.size}`;
}

function cachedCoverThumb(file, st, width) {
  const key = coverThumbCacheKey(file, st, width);
  const hit = thumbCache.get(key);
  if (hit) { thumbCache.delete(key); thumbCache.set(key, hit); return hit.body; }
  const disk = thumbDiskPath(key);
  if (statOrNull(disk)?.isFile()) {
    try {
      const body = fs.readFileSync(disk);
      cacheThumb(key, body);
      return body;
    } catch { /* 读盘失败就退回重新生成 */ }
  }
  return null;
}

async function coverThumb(file, st, base64, width) {
  const sharp = loadSharp();
  if (!sharp) return null;
  const cached = cachedCoverThumb(file, st, width);
  if (cached) return cached;
  const key = coverThumbCacheKey(file, st, width);
  const disk = thumbDiskPath(key);

  const body = await sharp(Buffer.from(base64, 'base64'))
    .rotate()
    .resize({ width, height: width * 2, fit: 'inside', withoutEnlargement: true })
    // 封面多为截图，透明区域统一压到纸面色，避免缩略后露黑底。
    .flatten({ background: '#FDFDF9' })
    .jpeg({ quality: 78 })
    .toBuffer();
  // 写盘失败不影响本次响应，只是下一次还要重新生成。
  try {
    fs.mkdirSync(THUMB_DIR, { recursive: true });
    fs.writeFileSync(disk, body, { mode: 0o600 });
    pruneThumbDisk();
  } catch {}
  cacheThumb(key, body);
  return body;
}

/// 磁盘上的图片文件按宽度出缩略图，供 `/files/` 路由使用。
///
/// 卡片封面多数是相对路径引用的原图（`![[resources/attachments/…]]`），
/// 一张几百 KB 到 1MB，走隧道时和缩略图差一个数量级。
async function fileThumb(file, st, width) {
  const sharp = loadSharp();
  if (!sharp) return null;
  const key = 'v2:file:' + file + '@' + width + ':' + st.mtimeMs + ':' + st.size;
  const hit = thumbCache.get(key);
  if (hit) { thumbCache.delete(key); thumbCache.set(key, hit); return hit.body; }

  const disk = thumbDiskPath(key);
  if (statOrNull(disk)?.isFile()) {
    try {
      const body = fs.readFileSync(disk);
      cacheThumb(key, body);
      return body;
    } catch { /* 读盘失败就退回重新生成 */ }
  }

  // sharp 直接吃文件路径，省掉一次 readFile 与 Buffer 拷贝。
  const body = await sharp(file)
    .rotate()
    .resize({ width, height: width * 2, fit: 'inside', withoutEnlargement: true })
    .flatten({ background: '#FDFDF9' })
    .jpeg({ quality: 78 })
    .toBuffer();
  try {
    fs.mkdirSync(THUMB_DIR, { recursive: true });
    fs.writeFileSync(disk, body, { mode: 0o600 });
    pruneThumbDisk();
  } catch {}
  cacheThumb(key, body);
  return body;
}

/* ---------- API 实现 ---------- */

function buildTree() {
  function scan(dir) {
    const children = [];
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return children; }
    entries.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN', { numeric: true }));
    for (const e of entries) {
      if (IGNORE_FILES.has(e.name) || e.name.startsWith('.')) continue;
      if (e.isDirectory()) {
        children.push({
          name: e.name,
          relPath: relToNotes(path.join(dir, e.name)),
          children: scan(path.join(dir, e.name)),
        });
      }
    }
    return children;
  }
  return { name: '全部笔记', relPath: '', children: scan(NOTES) };
}

function buildCards(dirFilter) {
  const resolveImage = documents.createImageResolver();
  const cards = [];
  const liveFiles = new Set();
  walk(NOTES, (full) => {
    liveFiles.add(full);
    const rel = relToNotes(full);
    if (EXCLUDED_CARD_PATHS.has(rel)) return;
    if (dirFilter && !(rel + '/').startsWith(dirFilter.replace(/\/+$/, '') + '/')) return;
    const st = statOrNull(full);
    if (!st) return;
    if (path.extname(full).toLowerCase() !== '.md') {
      cards.push({ relPath: rel, title: path.basename(rel), isMarkdown: false, mtime: st.mtimeMs, size: st.size, excerpt: '', dir: path.dirname(rel) === '.' ? '' : path.dirname(rel) });
      return;
    }
    let meta;
    try { meta = readCardMeta(full, rel, st); } catch { return; }
    cards.push({
      relPath: rel,
      isMarkdown: true,
      mtime: st.mtimeMs,
      size: st.size,
      dir: path.dirname(rel) === '.' ? '' : path.dirname(rel),
      ...cardDetails(meta, rel, resolveImage),
    });
  });
  for (const file of cardMetaCache.keys()) if (!liveFiles.has(file)) cardMetaCache.delete(file);
  noteCache.prune(liveFiles);
  cards.sort((a, b) => b.mtime - a.mtime);
  return cards;
}

function searchDocs(q) {
  return knowledge.search(q);
}

/* ---------- HTTP ---------- */

function sendJSON(res, code, obj) {
  responses.json(res, code, obj);
}
function sendDocument(req, res, doc) {
  const { content, ...metadata } = doc;
  // version hashes the original content; resolved links/media are also live inputs.
  responses.json(res, 200, doc, { validate: true, key: JSON.stringify(metadata) });
}

function sendFile(req, res, absPath) {
  const st = statOrNull(absPath);
  if (!st || !st.isFile()) { res.writeHead(404); res.end('Not found'); return; }
  const headers = {
    'Content-Type': MIME[path.extname(absPath).toLowerCase()] || 'application/octet-stream',
    'Content-Length': st.size, 'Cache-Control': 'private, no-cache', 'Accept-Ranges': 'bytes',
    ETag: responses.etag(st),
  };
  const staticText = absPath.startsWith(PUBLIC_DIR + path.sep) && st.size <= 2 * 1024 * 1024 && /\.(html|css|js|json)$/.test(absPath);
  if (staticText) headers.Vary = 'Accept-Encoding';
  // Weak validators cannot satisfy If-Range: return the complete current file.
  const range = req.headers['if-range'] ? null : req.headers.range;
  if (!range && ['GET', 'HEAD'].includes(req.method) && responses.fresh(req, headers.ETag)) {
    delete headers['Content-Length']; res.writeHead(304, headers); res.end(); return;
  }
  if (!range && staticText) {
    const cached = responses.staticBody(absPath, st), gzip = responses.wantsGzip(req);
    const body = gzip ? cached.gzip : cached.body;
    headers.Vary = 'Accept-Encoding'; headers['Content-Length'] = body.length;
    if (gzip) headers['Content-Encoding'] = 'gzip';
    res.writeHead(200, headers); res.end(req.method === 'HEAD' ? undefined : body); return;
  }
  let start = 0, end = st.size - 1, status = 200;
  if (range) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (match && (match[1] || match[2])) {
      if (!match[1]) { const count = Number(match[2]); start = Math.max(0, st.size - count); }
      else { start = Number(match[1]); if (match[2]) end = Math.min(end, Number(match[2])); }
    }
    if (!match || (!match[1] && !match[2]) || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end || start >= st.size || (!match[1] && Number(match[2]) === 0)) {
      res.writeHead(416, { ...headers, 'Content-Length': 0, 'Content-Range': `bytes */${st.size}` }); res.end(); return;
    }
    status = 206; headers['Content-Range'] = `bytes ${start}-${end}/${st.size}`;
    headers['Content-Length'] = end - start + 1;
  }
  res.writeHead(status, headers);
  if (req.method === 'HEAD' || st.size === 0) { res.end(); return; }
  const stream = fs.createReadStream(absPath, { start, end });
  stream.on('error', () => res.destroy());
  res.on('close', () => stream.destroy());
  stream.pipe(res);
}

const server = http.createServer(async (req, res) => {
  res.atlasRequest = req;
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' https: data:; media-src 'self' https:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
  try {
    const u = new URL(req.url, 'http://localhost');
    const p = decodeURIComponent(u.pathname);
    if (process.env.ATLAS_PUBLIC_URL && req.headers['x-forwarded-proto'] === 'http') {
      res.writeHead(308, { Location: process.env.ATLAS_PUBLIC_URL + u.pathname + u.search, 'Cache-Control': 'no-store' });
      res.end(); return;
    }
    if (await auth.handle(req, res, p)) return;
    if (p === '/login') { sendFile(req, res, path.join(PUBLIC_DIR, 'login.html')); return; }
    // 图标必须免登录：iOS「添加到主屏幕」会在无会话 / 分享页场景下抓取 apple-touch-icon，
    // 若被 302 到 /login，客户端拿到 HTML 而非图片，图标就会缺失。
    if (['/favicon.svg', '/apple-touch-icon-180.png', '/apple-touch-icon-192.png', '/apple-touch-icon-512.png'].includes(p) && req.method === 'GET') {
      sendFile(req, res, path.join(PUBLIC_DIR, p.slice(1))); return;
    }
    if (['/reader.js', '/page-touch.js', '/atlas-ui.css', '/vendor/marked.min.js', '/vendor/highlight.min.js', '/vendor/hl-theme.css'].includes(p) && req.method === 'GET') {
      sendFile(req, res, path.join(PUBLIC_DIR, p.slice(1))); return;
    }
    if (p.startsWith('/share/') || p.startsWith('/s/')) {
      res.setHeader('X-Robots-Tag', 'noindex, nofollow');
      const match = /^\/s\/([A-Za-z0-9_-]{22})(?:\/(doc|file))?\/?$/.exec(p);
      const share = match && shares.get(match[1]);
      const doc = share && documents.read(share.relPath);
      if (!doc || !['GET', 'HEAD'].includes(req.method)) { sendJSON(res, 404, { error: '分享不存在或已取消' }); return; }
      if (!match[2]) { sendFile(req, res, path.join(PUBLIC_DIR, 'share.html')); return; }
      if (match[2] === 'doc') { sendDocument(req, res, doc); return; }
      const asset = u.searchParams.get('path');
      const absolute = Object.values(doc.assets).includes(asset) ? safeResolve(VAULT, asset) : null;
      if (!absolute) { sendJSON(res, 404, { error: '图片不存在' }); return; }
      if (path.extname(absolute).toLowerCase() === '.svg') res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'");
      sendFile(req, res, absolute); return;
    }
    if (!auth.session(req)) {
      if (p.startsWith('/api/') || p.startsWith('/files/')) sendJSON(res, 401, { error: '请先登录' });
      else { res.writeHead(302, { Location: '/login', 'Cache-Control': 'no-store' }); res.end(); }
      return;
    }
    /* 游客会话：只读，且只能看到内置示例内容。
       独立于主库分支，写操作与主库附件一律拒绝，不做逐个按钮的隐藏式防护。 */
    if (auth.session(req).guest) {
      res.setHeader('X-Robots-Tag', 'noindex, nofollow');
      if (req.method !== 'GET' && req.method !== 'HEAD') { sendJSON(res, 403, { error: '游客访问为只读，不能修改内容' }); return; }
      if (p === '/' || p === '/index.html') { sendFile(req, res, path.join(PUBLIC_DIR, 'index.html')); return; }
      if (p === '/api/tree') { responses.json(res, 200, demo.tree(), { validate: true, key: 'demo-tree' }); return; }
      if (p === '/api/cards') {
        const cards = demo.cards(u.searchParams.get('dir') || '');
        responses.json(res, 200, { cards }, { validate: true, key: 'demo-cards-' + (u.searchParams.get('dir') || '') });
        return;
      }
      if (p === '/api/doc') {
        const doc = demo.read(u.searchParams.get('path') || '');
        if (!doc) { sendJSON(res, 404, { error: 'not found' }); return; }
        sendDocument(req, res, doc); return;
      }
      if (p === '/api/search') {
        const q = (u.searchParams.get('q') || '').trim();
        sendJSON(res, 200, { query: q, results: demo.search(q) }); return;
      }
      // 示例配图：只允许 public/covers/ 白名单内的文件名
      if (p.startsWith('/files/')) {
        const name = p.slice('/files/'.length);
        const allowed = demo.image(decodeURIComponent(name));
        if (!allowed) { sendJSON(res, 404, { error: '游客模式下不可访问该文件' }); return; }
        sendFile(req, res, path.join(PUBLIC_DIR, 'covers', allowed)); return;
      }
      res.writeHead(404); res.end('Not found'); return;
    }
    if (p === '/api/cover' && ['GET', 'HEAD'].includes(req.method)) {
      const rel = u.searchParams.get('path') || '', full = safeResolve(NOTES, rel);
      const st = full && statOrNull(full);
      if (!st?.isFile() || path.extname(full).toLowerCase() !== '.md') { sendJSON(res, 404, { error: '封面不存在' }); return; }

      // 可选宽度：卡片只需几百像素，原图动辄数百 KB。缺省不带 w 时仍返回原图，
      // 网页端与既有调用方行为不变。
      const width = thumbnailWidth(u.searchParams.get('w'));
      const baseTag = responses.etag(st);
      if (width) {
        const thumbTag = baseTag.slice(0, -1) + '-thumb-v2-w' + width + '"';
        const thumbHeaders = {
          'Content-Type': 'image/jpeg',
          'Cache-Control': 'private, no-cache',
          ETag: thumbTag,
        };
        // 命中内存或磁盘缩略图缓存时，直接走 304 或返回缩略图，跳过读取整篇 Markdown。
        const cached = cachedCoverThumb(full, st, width);
        if (cached) {
          if (responses.fresh(req, thumbTag)) { res.writeHead(304, thumbHeaders); res.end(); return; }
          thumbHeaders['Content-Length'] = cached.length;
          res.writeHead(200, thumbHeaders); res.end(req.method === 'HEAD' ? undefined : cached); return;
        }
      }

      const entry = noteCache.read(full, st);
      const source = coverFrom(entry.content, rel, documents.createImageResolver(), entry);
      const match = source?.match(/^data:(image\/(?:png|jpeg|gif|webp|avif|bmp));base64,(.+)$/);
      if (!match) { sendJSON(res, 404, { error: '封面不存在' }); return; }

      let tag = width ? baseTag.slice(0, -1) + '-thumb-v2-w' + width + '"' : baseTag;
      const headers = {
        'Content-Type': width ? 'image/jpeg' : match[1],
        // 私有缓存必须重新验证；相同 URL 的封面可能已被替换。
        'Cache-Control': 'private, no-cache',
        ETag: tag,
      };
      let body = null;
      if (width) {
        try { body = await coverThumb(full, st, match[2], width); } catch { body = null; }
      }
      if (!body) {
        // sharp 未安装或解码失败时退回原图，并恢复真实 Content-Type。
        body = responses.coverBody(full, st, match[2]);
        headers['Content-Type'] = match[1];
        tag = baseTag;
        headers.ETag = tag;
      }
      if (responses.fresh(req, tag)) { res.writeHead(304, headers); res.end(); return; }
      headers['Content-Length'] = body.length;
      res.writeHead(200, headers); res.end(req.method === 'HEAD' ? undefined : body); return;
    }
    if (p === '/api/share') {
      const absolute = safeResolve(NOTES, u.searchParams.get('path') || '');
      const rel = absolute ? path.relative(fs.realpathSync(NOTES), absolute).split(path.sep).join('/') : '';
      if (!documents.read(rel)) { sendJSON(res, 404, { error: '只能分享现有 Markdown 文档' }); return; }
      if (req.method === 'POST' || req.method === 'DELETE') {
        const expected = process.env.ATLAS_PUBLIC_URL || `http://${req.headers.host}`;
        if (req.headers.origin !== expected) { sendJSON(res, 403, { error: '请求来源无效' }); return; }
        try {
          await shareMutation(async () => {
            if (req.method === 'DELETE') await revokeShare(rel);
            else {
              const doc = documents.read(rel);
              if (!doc) throw Error('文档已不存在');
              shares.create(rel);
            }
          });
        } catch { sendJSON(res, 502, { error: '分享操作失败，请稍后重试' }); return; }
      } else if (req.method !== 'GET') { sendJSON(res, 405, { error: 'method not allowed' }); return; }
      const token = shares.find(rel);
      sendJSON(res, 200, { url: token ? (process.env.ATLAS_PUBLIC_URL || '') + '/s/' + token : null }); return;
    }
    if (p === '/api/doc' && (req.method === 'POST' || req.method === 'PUT' || req.method === 'DELETE')) {
      const expected = process.env.ATLAS_PUBLIC_URL || `http://${req.headers.host}`;
      if (req.headers.origin !== expected) { sendJSON(res, 403, { error: '请求来源无效' }); return; }
      const rel = u.searchParams.get('path') || '';
      if (req.method === 'POST') {
        // 创建新文档：仅允许 .md，父目录必须已存在，wx 排他创建避免覆盖同名文件
        const rel = u.searchParams.get('path') || '';
        if (path.extname(rel).toLowerCase() !== '.md') {
          sendJSON(res, 400, { error: '只能创建 Markdown 文档' }); return;
        }
        if (!rel || rel.includes('\0') || /(^|\/)\.\.?(\/|$)/.test(rel) || rel.split('/').some(part => !part)) {
          sendJSON(res, 400, { error: '路径格式无效' }); return;
        }
        const parentRel = path.posix.dirname(rel);
        const parentAbs = parentRel === '.' ? null : safeResolve(NOTES, parentRel);
        if (!parentRel || parentRel === '.' || !parentAbs || !statOrNull(parentAbs)?.isDirectory()) {
          sendJSON(res, 404, { error: '目标目录不存在，请先在知识库中创建' }); return;
        }
        const abs = safeResolveForCreate(NOTES, rel);
        if (!abs) { sendJSON(res, 400, { error: '路径不合法' }); return; }
        let title;
        try {
          const raw = await readBody(req, 64 * 1024);
          const payload = JSON.parse(raw);
          title = typeof payload.title === 'string' ? payload.title.trim() : '';
        } catch { sendJSON(res, 400, { error: '请求格式无效' }); return; }
        if (!title || title.length > 120) { sendJSON(res, 400, { error: '请填写标题（不超过 120 字）' }); return; }
        if (title.includes('\n') || title.includes('\r')) { sendJSON(res, 400, { error: '标题不能包含换行' }); return; }
        // 同名加时间戳后缀，绝不覆盖已有文档
        let target = abs, finalRel = rel;
        if (statOrNull(target)) {
          const ext = path.extname(abs), stem = abs.slice(0, -ext.length);
          finalRel = rel.slice(0, -4) + '-' + Date.now() + '.md';
          target = stem + '-' + Date.now() + ext;
        }
        try {
          fs.writeFileSync(target, `# ${title}\n\n`, { encoding: 'utf8', flag: 'wx', mode: 0o644 });
        } catch (e) {
          if (e.code === 'EEXIST') { sendJSON(res, 409, { error: '同名文档已存在' }); return; }
          sendJSON(res, 500, { error: '创建失败，原文件未改动' }); return;
        }
        const st = fs.statSync(target);
        sendJSON(res, 200, { ok: true, relPath: path.relative(fs.realpathSync(NOTES), target).split(path.sep).join('/'), version: versionOf(`# ${title}\n\n`), mtime: st.mtimeMs, size: st.size });
        return;
      }
      const abs = safeResolve(NOTES, rel);
      if (!abs || !statOrNull(abs) || !statOrNull(abs).isFile() || path.extname(abs).toLowerCase() !== '.md') {
        sendJSON(res, 404, { error: '文档不存在或不是 Markdown' }); return;
      }
      if (req.method === 'PUT') {
        let text;
        try { text = await readBody(req, 8 * 1024 * 1024); }
        catch { sendJSON(res, 413, { error: '内容过大' }); return; }
        let payload;
        try { payload = JSON.parse(text); } catch { sendJSON(res, 400, { error: '请求格式无效' }); return; }
        if (!payload || typeof payload.content !== 'string' || !payload.content.trim()) { sendJSON(res, 400, { error: '内容不能为空' }); return; }
        if (typeof payload.version !== 'string' || !/^[a-f0-9]{64}$/.test(payload.version)) {
          sendJSON(res, 428, { error: '请重新打开文档后保存，缺少有效的文档版本' }); return;
        }
        // 原子写入：先写临时文件再 rename，避免写一半损坏原文档
        const tmp = abs + '.atlas-tmp-' + process.pid;
        try {
          fs.writeFileSync(tmp, payload.content, 'utf8');
          // Revalidate after reading the request and preparing the new file.
          // No await between comparison and rename, so browser saves serialize.
          const current = safeResolve(NOTES, rel);
          if (current !== abs || versionOf(fs.readFileSync(abs, 'utf8')) !== payload.version) {
            fs.unlinkSync(tmp);
            sendJSON(res, 409, { error: '文档已被其他窗口或外部程序修改，草稿已保留。请复制草稿，重新打开文档后合并修改。' }); return;
          }
          fs.renameSync(tmp, abs);
        } catch {
          try { fs.unlinkSync(tmp); } catch {}
          sendJSON(res, 500, { error: '写入失败，原文档未改动' }); return;
        }
        const st = fs.statSync(abs);
        sendJSON(res, 200, { ok: true, version: versionOf(payload.content), mtime: st.mtimeMs, size: st.size });
        return;
      }
      // DELETE：不移除数据，移入库内 .trash/（保留目录结构，可手动找回）
      const relPosix = path.relative(fs.realpathSync(NOTES), abs).split(path.sep).join('/');
      let dest = path.join(VAULT, '.trash', relPosix);
      if (statOrNull(dest)) {
        const ext = path.extname(dest);
        dest = dest.slice(0, -ext.length) + '.' + Date.now() + ext;
      }
      try {
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        await shareMutation(() => revokeShare(relPosix));
        fs.renameSync(abs, dest);
      } catch { sendJSON(res, 500, { error: '删除失败，文档未改动' }); return; }
      sendJSON(res, 200, { ok: true, trash: path.relative(VAULT, dest).split(path.sep).join('/') });
      return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') { sendJSON(res, 405, { error: 'method not allowed' }); return; }
    if (p === '/' || p === '/index.html') {
      sendFile(req, res, path.join(PUBLIC_DIR, 'index.html'));
      return;
    }
    if (p === '/api/tree') { responses.json(res, 200, buildTree(), { validate: true }); return; }
    if (p === '/api/cards') {
      const dir = u.searchParams.get('dir') || '';
      const sharedPaths = shares.paths();
      responses.json(res, 200, { cards: buildCards(dir).map(card => ({ ...card, isShared: card.isMarkdown && sharedPaths.has(card.relPath) })) }, { validate: true });
      return;
    }
    if (p === '/api/doc') {
      const rel = u.searchParams.get('path') || '';
      const abs = safeResolve(NOTES, rel);
      if (!abs || !statOrNull(abs)) { sendJSON(res, 404, { error: 'not found' }); return; }
      const st = fs.statSync(abs);
      if (!st.isFile()) { sendJSON(res, 404, { error: 'not found' }); return; }
      if (path.extname(abs).toLowerCase() === '.md') {
        const doc = documents.read(rel);
        if (!doc) { sendJSON(res, 404, { error: 'not found' }); return; }
        sendDocument(req, res, doc); return;
      } else {
        sendDocument(req, res, { relPath: rel, isMarkdown: false, mtime: st.mtimeMs, size: st.size });
      }
      return;
    }
    if (p === '/api/search') {
      const q = (u.searchParams.get('q') || '').trim();
      sendJSON(res, 200, { query: q, results: searchDocs(q) });
      return;
    }
    if (p.startsWith('/vendor/')) {
      const abs = safeResolve(PUBLIC_DIR, p.slice(1));
      if (!abs || !statOrNull(abs) || !statOrNull(abs).isFile()) { res.writeHead(404); res.end('Not found'); return; }
      sendFile(req, res, abs);
      return;
    }
    if (p.startsWith('/files/')) {
      const rel = p.slice('/files/'.length);
      const abs = /^(notes|resources)\//.test(rel) ? safeResolve(VAULT, rel) : null;
      const st = abs && statOrNull(abs);
      if (!st?.isFile()) { res.writeHead(404); res.end('Not found'); return; }
      const ext = path.extname(abs).toLowerCase();

      // 图片可按宽度出缩略图。原图常常几百 KB，卡片封面只需要几百像素。
      const width = thumbnailWidth(u.searchParams.get('w'));
      if (width && ext !== '.svg' && IMAGE_EXT.test(ext)) {
        const thumb = await fileThumb(abs, st, width).catch(() => null);
        if (thumb) {
          const base = responses.etag(st);
          const headers = {
            'Content-Type': 'image/jpeg',
            // 内容可缓存，使用 ETag 校验后再复用，避免同地址图片更新后滞留。
            'Cache-Control': 'private, no-cache',
            ETag: base.slice(0, -1) + '-thumb-v2-w' + width + '"',
          };
          if (responses.fresh(req, headers.ETag)) { res.writeHead(304, headers); res.end(); return; }
          headers['Content-Length'] = thumb.length;
          res.writeHead(200, headers);
          res.end(req.method === 'HEAD' ? undefined : thumb);
          return;
        }
      }

      if (['.html', '.js', '.css', '.xml'].includes(ext)) {
        res.setHeader('Content-Disposition', 'attachment');
        res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'");
      }
      if (ext === '.svg') res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'");
      sendFile(req, res, abs);
      return;
    }
    res.writeHead(404); res.end('Not found');
  } catch (err) {
    console.error('[error]', err);
    sendJSON(res, err instanceof URIError ? 400 : 500, { error: '请求无法处理' });
  }
});

server.listen(PORT, '127.0.0.1', () => {
  const n = buildCards('');
  console.log(`Atlas 知识库工作台已启动: http://localhost:${server.address().port}`);
  console.log(`数据源: ${NOTES}`);
  console.log(`已索引 ${n.length} 个文件（其中 Markdown ${n.filter((c) => c.isMarkdown).length} 篇）`);
});
