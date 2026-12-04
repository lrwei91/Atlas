'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');
const { JSDOM } = require('jsdom');
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function waitFor(check) {
  for (let i = 0; i < 200; i++) { if (check()) return; await pause(5); }
  throw Error('UI condition timeout');
}

async function serverTests() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-regression-'));
  const vault = path.join(tmp, 'vault'), state = path.join(tmp, 'state');
  fs.mkdirSync(path.join(vault, 'notes'), { recursive: true });
  fs.mkdirSync(path.join(vault, 'resources'));
  fs.writeFileSync(path.join(vault, 'notes', 'test.md'), '# Original\n旧内容');
  const child = spawn(process.execPath, [path.join(__dirname, 'server.js')], {
    env: { ...process.env, PORT: '0', ATLAS_VAULT: vault, ATLAS_STATE_DIR: state, ATLAS_PUBLIC_URL: 'https://note.lrwei91.cn' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const exited = new Promise(resolve => child.once('exit', resolve));
  try {
    const base = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Error('Startup timeout')), 10000);
      child.stdout.on('data', data => { const m = String(data).match(/http:\/\/localhost:(\d+)/); if (m) { clearTimeout(timer); resolve('http://127.0.0.1:' + m[1]); } });
      child.once('exit', () => { clearTimeout(timer); reject(Error('Startup failed')); });
    });
    let cookie = '';
    const headers = () => ({ Origin: 'https://note.lrwei91.cn', Cookie: cookie, 'Content-Type': 'application/json' });
    function chunked(method, route, input, splitChar) {
      const body = Buffer.from(JSON.stringify(input));
      const split = body.indexOf(Buffer.from(splitChar)) + 1;
      assert.ok(split > 0);
      return new Promise((resolve, reject) => {
        const req = http.request(base + route, { method, headers: { ...headers(), 'Content-Length': body.length } }, res => {
          let text = '';
          res.on('data', chunk => { text += chunk; });
          res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: JSON.parse(text) }));
        });
        req.on('error', reject); req.write(body.subarray(0, split));
        setTimeout(() => req.end(body.subarray(split)), 30);
      });
    }
    const credentials = { username: '中文管理员', password: '中文密码-emoji-🙂-123' };
    const setup = await chunked('POST', '/auth/setup', { ...credentials, setupToken: fs.readFileSync(path.join(state, 'setup-token'), 'utf8') }, '中');
    assert.equal(setup.status, 200); cookie = setup.headers['set-cookie'][0].split(';')[0];
    const login = await chunked('POST', '/auth/login', credentials, '🙂');
    assert.equal(login.status, 200);
    const getDoc = async () => (await fetch(base + '/api/doc?path=test.md', { headers: headers() })).json();
    const put = input => fetch(base + '/api/doc?path=test.md', { method: 'PUT', headers: headers(), body: JSON.stringify(input) });
    const doc = await getDoc();
    assert.match(doc.version, /^[a-f0-9]{64}$/);
    const content = '# 中文标题\n中文保存内容🙂';
    const saved = await chunked('PUT', '/api/doc?path=test.md', { content, version: doc.version }, '中');
    assert.equal(saved.status, 200); assert.equal((await getDoc()).content, content);
    assert.equal(fs.readFileSync(path.join(vault, 'notes', 'test.md'), 'utf8'), content);
    assert.equal((await put({ content: 'Missing version' })).status, 428);
    assert.equal((await put({ content: 'Stale save', version: doc.version })).status, 409);
    const current = await getDoc();
    fs.writeFileSync(path.join(vault, 'notes', 'test.md'), '# 知识库\nNew external edit');
    assert.equal((await put({ content: 'Browser stale draft', version: current.version })).status, 409);
    assert.match((await getDoc()).content, /New external edit/);
    const both = await getDoc();
    assert.equal((await put({ content: '# Tab one', version: both.version })).status, 200);
    assert.equal((await put({ content: '# Tab two', version: both.version })).status, 409);
    assert.equal((await getDoc()).content, '# Tab one');
    assert.equal(fs.readdirSync(path.join(vault, 'notes')).some(n => n.includes('atlas-tmp')), false);
    // Frontmatter covers feed the existing mobile card field without leaking into excerpts.
    const inlineCover = 'data:image/jpeg;base64,/9j/2Q==';
    fs.writeFileSync(path.join(vault, 'resources', 'body.png'), Buffer.from('image'));
    fs.mkdirSync(path.join(vault, 'resources', 'fallback-covers'));
    fs.writeFileSync(path.join(vault, 'resources', 'fallback-covers', '工具 封面.png'), Buffer.from('fallback'));
    fs.mkdirSync(path.join(vault, 'resources', 'attachments', 'nested'), { recursive: true });
    fs.writeFileSync(path.join(vault, 'resources', 'attachments', 'nested', 'original.png'), 'original');
    const coverNotes = {
      'cover-field.md': '---\ncover: "resources/fallback-covers/工具 封面.png"\n---\n# 字段封面\n这是应当显示的正文摘要。\n![](resources/body.png)',
      'cover-fallback-only.md': '---\ncover: "resources/fallback-covers/工具 封面.png"\n---\n# 没有图片',
      'cover-body-data.md': `---\ncover: resources/fallback-covers/工具 封面.png\n---\n# Body\n![](${inlineCover})`,
      'cover-body-remote.md': '---\ncover: resources/fallback-covers/工具 封面.png\n---\n# Body\n![](https://example.com/original.jpg)',
      'cover-mixed.md': '# Mixed\n<img src="resources/body.png">\n![[resources/fallback-covers/工具 封面.png]]',
      'cover-code.md': '# Code\n```md\n![](resources/fallback-covers/工具 封面.png)\n```\n![original][image]\n\n[image]: resources/body.png',
      'cover-attachment.md': '---\ncover: resources/fallback-covers/工具 封面.png\n---\n# Attachment\n![[original.png|300]]',
      'cover-live.md': '---\ncover: resources/fallback-covers/工具 封面.png\n---\n# Live\n![](resources/live.png)',
      'cover-field-data.md': `---\ncover: '${inlineCover}'\n---\n# AI cover`,
      'cover-field-wiki.md': '---\ncover: "[[resources/body.png]]"\n---\n# Wiki',
      'cover-field-relative.md': '---\ncover: ../resources/body.png # cover\n---\n# Relative',
      'cover-field-unsafe.md': '---\ncover: "../../outside.png"\n---\n# Unsafe\n![](resources/body.png)',
      'cover-field-missing.md': `---\ncover: resources/missing.png\n![封面](${inlineCover})\n---\n# Legacy`,
      'cover-field-priority.md': `---\ncover: resources/body.png\n![封面](${inlineCover})\n---\n# Priority`,
      'cover-field-body.md': '# Body\ncover: resources/body.png',
      '00-notes-index.md': '# Notes Index\nIndex remains readable.',
      'cover.md': `---\n![封面](${inlineCover})\n---\n# 封面测试\n这是应当显示的正文摘要。`,
      'cover-legacy-body.md': `---\n![封面](${inlineCover})\n---\n# Legacy\n![](resources/body.png)`,
      'cover-crlf.md': `\uFEFF---\r\n![封面](${inlineCover})\r\n...\r\n# Cover`,
      'cover-tall.md': '---\n![封面](data:image/jpeg;base64,' + Buffer.from('ffd8ffc000070804b00258ffd9', 'hex').toString('base64') + ')\n---\n# Tall',
      'cover-body.md': '# Body\n![](resources/body.png)\n---\nLater\n---',
      'cover-unsafe.md': '---\n![封面](data:text/html;base64,AAAA)\n---\n# Unsafe\n![](resources/body.png)',
      'cover-percent.md': '# Percent\n![](bad%.png)',
    };
    for (const [name, text] of Object.entries(coverNotes)) fs.writeFileSync(path.join(vault, 'notes', name), text);
    const coverCards = (await (await fetch(base + '/api/cards', { headers: headers() })).json()).cards;
    const coverCard = name => coverCards.find(card => card.relPath === name);
    assert.equal(coverCard('cover-field.md').cover, '/files/resources/body.png');
    assert.equal(coverCard('cover-fallback-only.md').cover, '/files/resources/fallback-covers/' + encodeURIComponent('工具 封面.png'));
    const managedCoverPath = 'resources/covers/' + 'a'.repeat(16) + '/' + 'b'.repeat(64) + '.jpg';
    fs.mkdirSync(path.dirname(path.join(vault, managedCoverPath)), { recursive: true });
    fs.writeFileSync(path.join(vault, managedCoverPath), Buffer.from('managed-image-fixture'));
    fs.writeFileSync(path.join(vault, 'notes', 'managed-cover.md'), '---\ncover: "' + managedCoverPath + '"\n---\n# Managed\n![](resources/body.png)');
    const managedCards = (await (await fetch(base + '/api/cards', { headers: { Cookie: cookie } })).json()).cards;
    assert.equal(managedCards.find(card => card.relPath === 'managed-cover.md').cover, '/files/' + managedCoverPath);
    fs.unlinkSync(path.join(vault, 'notes', 'managed-cover.md'));

    assert.equal(coverCard('cover-body-remote.md').cover, 'https://example.com/original.jpg');
    assert.equal(coverCard('cover-body-data.md').cover, '/api/cover?path=cover-body-data.md');
    assert.equal(coverCard('cover-body-data.md').chars, 4, 'body image Base64 must not contribute to card or total character counts');
    assert.equal((await fetch(base + coverCard('cover-body-data.md').cover, { headers: headers() })).headers.get('content-type'), 'image/jpeg');
    for (const name of ['cover-legacy-body.md', 'cover-mixed.md', 'cover-code.md']) assert.equal(coverCard(name).cover, '/files/resources/body.png');
    assert.equal(coverCard('cover-attachment.md').cover, '/files/resources/attachments/nested/original.png');
    assert.equal(coverCard('cover-live.md').cover, null);
    fs.writeFileSync(path.join(vault, 'resources', 'live.png'), 'live image');
    const liveCards = () => fetch(base + '/api/cards', { headers: headers() }).then(res => res.json());
    assert.equal((await liveCards()).cards.find(c => c.relPath === 'cover-live.md').cover, '/files/resources/live.png');
    fs.unlinkSync(path.join(vault, 'resources', 'live.png'));
    assert.equal((await liveCards()).cards.find(c => c.relPath === 'cover-live.md').cover, null);
    assert.equal(coverCard('cover-field.md').excerpt, '这是应当显示的正文摘要。');
    assert.equal(require('./public/reader').prepare(coverNotes['cover-field.md']).includes('fallback-covers'), false);
    const fieldImage = await fetch(base + coverCard('cover-fallback-only.md').cover, { headers: headers() });
    assert.equal(fieldImage.status, 200);
    assert.equal(await fieldImage.text(), 'fallback');
    assert.equal((await fetch(base + coverCard('cover-field.md').cover)).status, 401);
    assert.equal(coverCard('cover-field-data.md').cover, '/api/cover?path=cover-field-data.md');
    assert.equal((await fetch(base + coverCard('cover-field-data.md').cover, { headers: headers() })).headers.get('content-type'), 'image/jpeg');
    for (const name of ['cover-field-wiki.md', 'cover-field-relative.md', 'cover-field-unsafe.md', 'cover-field-priority.md']) assert.equal(coverCard(name).cover, '/files/resources/body.png');
    assert.equal(coverCard('cover-field-missing.md').cover, '/api/cover?path=cover-field-missing.md');
    assert.equal(coverCard('cover-field-body.md').cover, null);
    assert.equal(coverCard('00-notes-index.md'), undefined);
    const indexDoc = await (await fetch(base + '/api/doc?path=00-notes-index.md', { headers: headers() })).json();
    assert.match(indexDoc.content, /Notes Index/);
    assert.equal(coverCard('cover.md').cover, '/api/cover?path=cover.md');
    assert.equal(coverCard('cover.md').excerpt, '这是应当显示的正文摘要。');
    assert.equal(coverCard('cover.md').chars, '封面测试这是应当显示的正文摘要。'.length);
    assert.equal(coverCard('cover-crlf.md').cover, '/api/cover?path=cover-crlf.md');
    assert.equal(coverCard('cover-tall.md').coverWidth, 600);
    assert.equal(coverCard('cover-tall.md').coverHeight, 1200);
    const image = await fetch(base + coverCard('cover.md').cover, { headers: headers() });
    assert.equal(image.headers.get('content-type'), 'image/jpeg');
    assert.deepEqual(Buffer.from(await image.arrayBuffer()), Buffer.from('/9j/2Q==', 'base64'));
    const tag = image.headers.get('etag');
    const cachedImage = await fetch(base + coverCard('cover.md').cover, { headers: { ...headers(), 'If-None-Match': tag } });
    assert.equal(cachedImage.status, 304); assert.equal(cachedImage.headers.get('content-length'), null);
    assert.equal((await cachedImage.text()), '');
    assert.equal((await fetch(base + coverCard('cover.md').cover, { headers: { 'If-None-Match': tag } })).status, 401);
    fs.writeFileSync(path.join(vault, 'notes', 'cover.md'), '---\n![封面](data:image/png;base64,aW1hZ2U=)\n---\n# Changed');
    const changedCover = await fetch(base + coverCard('cover.md').cover, { headers: { ...headers(), 'If-None-Match': tag } });
    assert.equal(changedCover.status, 200); assert.equal(changedCover.headers.get('content-type'), 'image/png');
    assert.equal(await changedCover.text(), 'image');
    fs.writeFileSync(path.join(vault, 'notes', 'cover.md'), '# No cover');
    assert.equal((await fetch(base + coverCard('cover.md').cover, { headers: headers() })).status, 404);
    assert.equal(coverCard('cover-body.md').cover, '/files/resources/body.png');
    assert.equal(coverCard('cover-unsafe.md').cover, '/files/resources/body.png');
    assert.equal(coverCard('cover-percent.md').cover, null);
    const binaryHits = await (await fetch(base + '/api/search?q=' + encodeURIComponent('/9j/2Q'), { headers: headers() })).json();
    assert.equal(binaryHits.results.length, 0, 'image Base64 must not pollute text search');
    for (const name of Object.keys(coverNotes)) fs.unlinkSync(path.join(vault, 'notes', name));
    console.log('PASS: frontmatter inline covers, body fallback, safe image types, metadata-free excerpts');
    const readBody = require('./request-body');
    await assert.rejects(readBody((async function* () { yield Buffer.from('123'); yield Buffer.from('456'); })(), 5));

    // Exercise the real launcher while replacing only its browser-opening command.
    const bin = path.join(tmp, 'bin'); fs.mkdirSync(bin);
    const opened = path.join(tmp, 'opened');
    fs.writeFileSync(path.join(bin, 'open'), '#!/bin/sh\nprintf "%s" "$1" > "$ATLAS_TEST_OPENED"\n', { mode: 0o700 });
    const launch = spawn('/bin/bash', [path.join(__dirname, 'start.command')], {
      env: { ...process.env, ATLAS_NODE: process.execPath, ATLAS_LOCAL_URL: base, ATLAS_TEST_OPENED: opened, PATH: bin + ':' + process.env.PATH },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    assert.equal(await new Promise(resolve => launch.once('exit', resolve)), 0);
    assert.equal(fs.readFileSync(opened, 'utf8'), 'https://note.lrwei91.cn/');
    console.log('PASS: split UTF-8 setup/login/save, byte limit, missing/stale versions, external edits, two editors, launcher URL');
    for (const dir of ['10-工作', '20-学习', 'C3', 'C4', 'C5', 'C6', 'C7']) fs.mkdirSync(path.join(vault, 'notes', dir));
    fs.writeFileSync(path.join(vault, 'notes', '10-工作/编辑靶子.md'), '# 编辑靶子\n原始编辑样本');
    fs.writeFileSync(path.join(vault, 'notes', '20-学习/删除靶子.md'), '# 删除靶子\n原始删除样本');
    for (const script of ['write-test.js', 'smoke-test.js']) {
      const test = spawn(process.execPath, [path.join(__dirname, script)], {
        env: { ...process.env, ATLAS_TEST_URL: base, ATLAS_TEST_COOKIE: cookie, ATLAS_TEST_VAULT: vault, ATLAS_TEST_WRITE: '1' },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      test.stdout.on('data', data => process.stdout.write(data));
      test.stderr.on('data', data => process.stderr.write(data));
      assert.equal(await new Promise(resolve => test.once('exit', resolve)), 0, script);
    }
  } finally { child.kill(); await exited; fs.rmSync(tmp, { recursive: true, force: true }); }
}

async function frontendTests() {
  const html = fs.readFileSync(path.join(__dirname, 'public/index.html'), 'utf8');
  const dom = new JSDOM(html, { url: 'http://localhost/', runScripts: 'outside-only' });
  const w = dom.window, errors = [], pending = new Map(), calls = [];
  const malicious = '<img src=x onerror=window.__injected=1>';
  const noteNames = ['A.md', 'B.md', '100%.md', '100%20.md', '中文 空格 #?.md', malicious + '/note.md'];
  const documents = new Map(noteNames.map(rel => [rel, { relPath: rel, isMarkdown: true, content: '# ' + rel, assets: {}, version: 'a'.repeat(64) }]));
  documents.set('file.pdf', { relPath: 'file.pdf', isMarkdown: false, size: 12, mtime: Date.now() });
  const cards = [...documents].map(([rel, doc], i) => ({
    relPath: rel, title: i === 0 ? 'Zulu' : i === 1 ? 'Alpha' : rel, isMarkdown: doc.isMarkdown,
    dir: rel.includes('/') ? malicious : '', mtime: Date.now() - (i === 2 ? 60 : i) * 86400e3, size: 12, chars: 12, excerpt: '',
  }));
  let deferDocs = false, deferSearch = false, saveStatus = 500;
  const reply = (body, status = 200) => ({ status, ok: status === 200, json: async () => body });
  w.addEventListener('error', e => { errors.push(e.message); e.preventDefault(); });
  w.confirm = () => false;
  w.fetch = async (url, options = {}) => {
    calls.push({ url, options });
    if (url === '/api/cards') return reply({ cards });
    if (url === '/api/tree') return reply({ children: [{ name: 'Work', relPath: 'Work', children: [] }] });
    if (url.startsWith('/api/share')) return reply({ url: null });
    if (url.startsWith('/api/search')) {
      if (deferSearch) return new Promise(resolve => pending.set(url, resolve));
      return reply({ results: [] });
    }
    const rel = new URL(url, 'http://localhost').searchParams.get('path');
    if (options.method === 'PUT') {
      const input = JSON.parse(options.body);
      assert.equal(input.version, documents.get(rel).version);
      if (saveStatus !== 200) return reply({ error: saveStatus === 409 ? '编辑冲突，草稿已保留' : '保存失败' }, saveStatus);
      documents.set(rel, { ...documents.get(rel), content: input.content, version: 'b'.repeat(64) });
      return reply({ ok: true, version: 'b'.repeat(64) });
    }
    if (deferDocs) return new Promise(resolve => pending.set(url, resolve));
    return reply(documents.get(rel));
  };
  const docURL = rel => '/api/doc?path=' + encodeURIComponent(rel);
  async function navigate(view, param) { w.setRoute(view, param); await pause(20); }
  try {
    for (const file of ['vendor/marked.min.js', 'reader.js']) w.eval(fs.readFileSync(path.join(__dirname, 'public', file), 'utf8'));
    w.eval(html.match(/<script>([\s\S]*?)<\/script>/)[1]);
    await waitFor(() => w.document.querySelectorAll('.card').length === cards.length);
    const mobileCover = 'data:image/jpeg;base64,/9j/2Q==';
    const mobileCard = w.document.createElement('div');
    mobileCard.innerHTML = w.mCardHTML({ ...cards[0], cover: mobileCover }, 0);
    assert.equal(mobileCard.querySelector('.cover-img img').getAttribute('src'), mobileCover);
    assert.equal(w.document.querySelector('.c-badge img'), null);
    const maliciousCard = [...w.document.querySelectorAll('.card')].find(el => el.dataset.rel === malicious + '/note.md');
    assert.equal(maliciousCard.querySelector('.c-badge').textContent, malicious);
    assert.equal(w.__injected, undefined);
    // Deterministic filter and title-order samples, including a 60-day-old note.
    w.document.querySelector('[data-f="period"][data-v="month"]').click();
    assert.equal(w.document.querySelectorAll('.card').length, cards.length - 1);
    w.document.querySelector('[data-f="sort"][data-v="title"]').click();
    const titles = [...w.document.querySelectorAll('.c-title')].map(el => el.textContent);
    assert.deepEqual(titles, [...titles].sort((a, b) => a.localeCompare(b, 'zh-CN')));

    const originalA = documents.get('A.md');
    documents.set('A.md', { ...originalA, content: '# A.md\n## 本文标题\n[[notes/B#B.md|跳转B]]\n[[#本文标题|页内标题]]\n[[resources/video.mp4|附件]]',
      links: { '#doc=notes%2FB%23B.md': {type:'document',path:'B.md',fragment:'B.md'}, '#doc=%23%E6%9C%AC%E6%96%87%E6%A0%87%E9%A2%98': {type:'document',path:'A.md',fragment:'本文标题'}, '#doc=resources%2Fvideo.mp4': {type:'asset',path:'resources/video.mp4'} } });
    await navigate('doc', 'A.md');
    const callsBeforeHeading = calls.filter(c=>c.url.startsWith('/api/doc')).length;
    w.document.querySelector('a[data-document-heading="本文标题"]').click(); await pause(10);
    assert.equal(calls.filter(c=>c.url.startsWith('/api/doc')).length, callsBeforeHeading);
    assert.equal(w.document.querySelector('a[href="/files/resources/video.mp4"]').getAttribute('target'), '_blank');
    w.document.querySelector('a[data-document-path="B.md"]').click(); await pause(20);
    assert.equal(w.parseHash().param, 'B.md');
    assert.match(w.document.querySelector('.article').textContent, /B.md/);
    assert.equal(calls.some(c=>c.url===docURL('notes/B#B.md')),false);
    documents.set('A.md', originalA);

    cards[0].isShared = true;
    await navigate('all');
    const shareNav = w.document.querySelector('[data-route="shared"]');
    assert.equal(shareNav.querySelector('.name').textContent, '分享笔记');
    assert.equal(shareNav.previousElementSibling.querySelector('.name').textContent, '全部笔记');
    assert.equal(shareNav.querySelector('.cnt').textContent, '1');
    shareNav.click(); await pause(20);
    assert.equal(w.parseHash().view, 'shared');
    assert.equal(w.document.querySelector('.view-head h1').textContent, '分享笔记');
    assert.equal(w.document.querySelectorAll('.card').length, 1);
    w.document.querySelector('.card').click(); await pause(20);
    assert.equal(w.parseHash().param, cards[0].relPath);
    cards[0].isShared = false;
    await navigate('shared');
    assert.equal(w.document.querySelectorAll('.card').length, 0);
    assert.match(w.document.querySelector('#main').textContent, /暂无已分享的笔记/);
    await navigate('all');

    deferDocs = true;
    await navigate('doc', 'A.md'); await navigate('doc', 'B.md');
    pending.get(docURL('B.md'))(reply(documents.get('B.md'))); await pause(10);
    pending.get(docURL('A.md'))(reply(documents.get('A.md'))); await pause(10);
    assert.equal(w.parseHash().param, 'B.md');
    assert.match(w.document.querySelector('.article').textContent, /B.md/);
    await navigate('doc', 'A.md'); await navigate('all');
    pending.get(docURL('A.md'))(reply(documents.get('A.md'))); await pause(10);
    assert.ok(w.document.querySelector('.grid'));
    deferDocs = false; deferSearch = true;
    await navigate('search', 'old'); await navigate('search', 'new');
    const result = title => ({ results: [{ relPath: 'A.md', title, dir: '', mtime: Date.now(), snippets: [] }] });
    pending.get('/api/search?q=new')(reply(result('new result'))); await pause(10);
    pending.get('/api/search?q=old')(reply(result('old result'))); await pause(10);
    assert.equal(w.document.querySelector('.r-title').textContent, 'new result');
    deferSearch = false;

    await navigate('doc', 'A.md'); w.document.querySelector('#btn-edit').click();
    const editor = w.document.querySelector('#editor'); editor.value += '\nUnsaved';
    await navigate('all');
    assert.equal(w.parseHash().param, 'A.md'); assert.equal(w.document.querySelector('#editor'), editor);
    w.location.hash = 'all'; await pause(20);
    assert.equal(w.parseHash().param, 'A.md'); assert.equal(w.document.querySelector('#editor'), editor);
    w.document.querySelector('#btn-cancel-edit').click(); assert.equal(w.document.querySelector('#editor'), editor);
    w.document.querySelector('#btn-save').click(); await pause(20);
    assert.equal(w.document.querySelector('#editor'), editor); assert.match(w.document.querySelector('#edit-status').textContent, /保存失败/);
    let warned = false; w.onbeforeunload({ preventDefault() { warned = true; } }); assert.equal(warned, true);
    saveStatus = 409; w.document.querySelector('#btn-save').click(); await pause(20);
    assert.match(w.document.querySelector('#edit-status').textContent, /草稿已保留/); assert.match(editor.value, /Unsaved/);
    saveStatus = 200; w.document.querySelector('#btn-save').click(); await waitFor(() => !w.document.querySelector('#editor'));
    assert.match(w.document.querySelector('.article').textContent, /Unsaved/); assert.equal(w.onbeforeunload, null);

    for (const rel of ['100%.md', '100%20.md', '中文 空格 #?.md']) {
      await navigate('all');
      const card = [...w.document.querySelectorAll('.card')].find(el => el.dataset.rel === rel);
      // Reset period filtering so the older percent-path fixture is available.
      if (!card) { w.document.querySelector('[data-f="period"][data-v="all"]').click(); }
      [...w.document.querySelectorAll('.card')].find(el => el.dataset.rel === rel).click(); await pause(20);
      assert.equal(w.parseHash().param, rel); assert.ok(w.document.querySelector('.article'));
    }
    await navigate('doc', 'file.pdf');
    assert.equal(w.document.querySelector('#btn-share'), null);
    assert.equal(w.document.querySelector('a[download]').getAttribute('href'), '/files/notes/file.pdf');
    assert.equal(calls.some(call => call.url === '/api/share?path=file.pdf'), false);
    w.document.querySelector('#btn-nav').click();
    assert.equal(w.document.querySelector('#btn-nav').getAttribute('aria-expanded'), 'true');
    assert.ok(w.document.querySelector('#sidebar').classList.contains('is-open'));
    w.document.querySelector('[data-dir="Work"]').click(); await pause(20);
    assert.equal(w.document.querySelector('#btn-nav').getAttribute('aria-expanded'), 'false');
    w.history.replaceState(null, '', '#doc=broken%'); w.renderView();
    assert.match(w.document.querySelector('#main').textContent, /链接格式无效/);
    assert.deepEqual(errors, []);
    console.log('PASS: escaped badges, real filters/sort, document/search races, dirty navigation/cancel/failure/conflict/success, encoded paths, PDF links, mobile menu, invalid hash');
  } finally { dom.window.close(); }
}

async function mobileFrontendTests() {
  const html = fs.readFileSync(path.join(__dirname, 'public/index.html'), 'utf8');
  const dom = new JSDOM(html, { url: 'http://localhost/', runScripts: 'outside-only' });
  const w = dom.window, errors = [], mediaListeners = [];
  const media = { matches: true, addEventListener: (_, fn) => mediaListeners.push(fn) };
  w.matchMedia = query => query.includes('max-width') ? media : { matches: false };
  w.confirm = () => false;
  w.HTMLElement.prototype.scrollTo = function() { this.scrollTop = 0; };
  const cards = [{ relPath: 'Work/A.md', title: 'A', isMarkdown: true, isShared: false, dir: 'Work', excerpt: 'Original body', chars: 50, mtime: Date.now() },
    { relPath: 'file.pdf', title: 'file.pdf', isMarkdown: false, dir: '', excerpt: '', size: 12, mtime: Date.now() }];
  const calls = [];
  w.addEventListener('error', e => { errors.push(e.message); e.preventDefault(); });
  w.fetch = async (url, options = {}) => {
    calls.push({ url, options });
    let body;
    if (url === '/api/cards') body = { cards };
    else if (url === '/api/tree') body = { children: [{ name: 'Work', relPath: 'Work', children: [] }] };
    else if (url === '/auth/status') body = { authenticated: true };
    else if (url.startsWith('/api/search')) body = { results: [] };
    else if (url.startsWith('/api/share')) body = { url: null };
    else if (url.includes('file.pdf')) body = { isMarkdown: false, size: 12, mtime: Date.now() };
    else body = { relPath: 'Work/A.md', isMarkdown: true, content: '# A\nOriginal body', assets: {}, version: 'a'.repeat(64) };
    return { status: 200, ok: true, json: async () => body };
  };
  const $ = selector => w.document.querySelector(selector);
  const touch = (target, type, x, y = 100, extra = {}) => {
    const point = { identifier: 1, clientX: x, clientY: y };
    const event = new w.Event(type, { bubbles: true, cancelable: type === 'touchmove' });
    Object.defineProperties(event, {
      touches: { value: type === 'touchend' || type === 'touchcancel' ? [] : [point], configurable: true },
      changedTouches: { value: [point], configurable: true },
    });
    for (const [key, value] of Object.entries(extra)) Object.defineProperty(event, key, { value });
    target.dispatchEvent(event); return event;
  };
  try {
    for (const file of ['vendor/marked.min.js', 'reader.js']) w.eval(fs.readFileSync(path.join(__dirname, 'public', file), 'utf8'));
    w.eval(html.match(/<script>([\s\S]*?)<\/script>/)[1]);
    await waitFor(() => $('#m-scroll .card'));
    const allTabCard = $('#m-scroll .card');
    const originalChips = $('#m-chips').firstChild;
    $('#m-scroll').scrollTop = 180;
    w.setRoute('shared'); await pause(20);
    w.setRoute('all'); await pause(20);
    assert.equal($('#m-scroll .card'), allTabCard, 'mobile tab return retains cards and images');
    assert.equal($('#m-scroll').scrollTop, 180, 'mobile tabs retain their scroll position');
    assert.equal($('#m-chips').firstChild, originalChips, 'unchanged filter chips are reused');
    $('#btn-nav').click(); assert.equal($('#m-mask').classList.contains('on'), true);
    // 侧栏支持明确关闭按钮、遮罩及向左滑动，关闭按钮恢复触发器焦点。
    assert.equal(w.document.activeElement, $('#btn-nav-close'));
    $('#btn-nav-close').click();
    assert.equal($('#sidebar').classList.contains('is-open'), false);
    assert.equal(w.document.activeElement, $('#btn-nav'));
    $('#btn-nav').click();
    $('#m-mask').click(); assert.equal($('#m-mask').classList.contains('on'), false);
    $('#btn-nav').click();
    touch($('#sidebar'), 'touchstart', 200);
    touch($('#sidebar'), 'touchmove', 30); touch($('#sidebar'), 'touchend', 30);
    await pause(200); assert.equal($('#sidebar').classList.contains('is-open'), false);
    assert.equal($('#m-mask').classList.contains('on'), false);
    w.setRoute('dir', 'Work'); await pause(20);
    const retainedMobileCard = $('#m-scroll .card');
    $('#m-scroll .card').click(); await waitFor(() => $('#m-reader-body .article'));
    $('#btn-m-back').click(); await waitFor(() => w.parseHash().view === 'dir');
    await pause(20);
    assert.equal(w.parseHash().param, 'Work');
    assert.equal($('#m-scroll .card'), retainedMobileCard, 'reader return must retain mobile card DOM');
    $('#m-scroll').scrollTop = 220;
    $('#m-scroll .card').click(); await pause(20); await waitFor(() => $('#m-reader-shell').classList.contains('on'));
    await waitFor(() => !$('#btn-m-more').disabled);
    const panel = $('#m-reader-shell');
    panel.getBoundingClientRect = () => ({ left: Number((panel.style.transform.match(/translateX\(([-\d.]+)px\)/) || [0, 0])[1]), width: 390 });
    touch($('#m-reader-body'), 'touchstart', 5);
    assert.equal(touch($('#m-reader-body'), 'touchmove', 8, 160).defaultPrevented, false);
    touch($('#m-reader-body'), 'touchend', 180, 160);
    assert.equal(panel.style.transform, ''); assert.equal(w.parseHash().view, 'doc');
    touch($('#m-reader-body'), 'touchstart', 5);
    touch($('#m-reader-body'), 'touchmove', 80);
    touch($('#m-reader-body'), 'touchmove', 145);
    assert.equal(panel.style.transform, 'translateX(140px)', 'gesture origin must stay fixed while panel moves');
    touch($('#m-reader-body'), 'touchcancel', 180); await pause(200);
    assert.equal(w.parseHash().view, 'doc'); assert.equal(panel.style.transform, '');
    assert.equal(panel.classList.contains('is-swiping'), false);
    touch($('#m-reader-body'), 'touchstart', 5);
    touch($('#m-reader-body'), 'touchmove', 145);
    touch($('#m-reader-body'), 'touchmove', 165, 100, { touches: [{ identifier: 1, clientX: 165, clientY: 100 }, { identifier: 2, clientX: 180, clientY: 100 }] });
    touch($('#m-reader-body'), 'touchend', 165);
    assert.equal(panel.style.transform, ''); assert.equal(w.parseHash().view, 'doc');
    touch($('#m-reader-body'), 'touchstart', 5);
    touch($('#m-reader-body'), 'touchmove', 145);
    w.dispatchEvent(new w.Event('resize'));
    touch($('#m-reader-body'), 'touchend', 165);
    assert.equal(panel.style.transform, ''); assert.equal(w.parseHash().view, 'doc');
    touch($('#m-reader-body'), 'touchstart', 80);
    touch($('#m-reader-body'), 'touchmove', 230); touch($('#m-reader-body'), 'touchend', 230);
    assert.equal(w.parseHash().view, 'doc', 'non-edge gesture must not navigate');
    touch($('#m-reader-body'), 'touchstart', 5);
    touch($('#m-reader-body'), 'touchmove', 50); touch($('#m-reader-body'), 'touchend', 50);
    await pause(200); assert.equal(w.parseHash().view, 'doc'); assert.equal(panel.style.transform, '');
    // A → B → swipe returns to A, then returns to the same list scroll position.
    w.setRoute('doc', 'Work/B.md'); await pause(20);
    // Linking back to A creates a new visit; it must still return to B first.
    w.setRoute('doc', 'Work/A.md'); await pause(20);
    $('#btn-m-back').click(); await pause(30); assert.equal(w.parseHash().param, 'Work/B.md');
    touch($('#m-reader-body'), 'touchstart', 5);
    touch($('#m-reader-body'), 'touchmove', 165); touch($('#m-reader-body'), 'touchend', 165);
    await pause(220); assert.equal(w.parseHash().param, 'Work/A.md');
    touch($('#m-reader-body'), 'touchstart', 5);
    touch($('#m-reader-body'), 'touchmove', 165); touch($('#m-reader-body'), 'touchend', 165);
    await pause(220); assert.equal(w.parseHash().view, 'dir');
    assert.equal($('#m-scroll').scrollTop, 220);
    $('#m-scroll .card').click(); await pause(20);
    $('#btn-m-more').click();
    assert.equal($('#btn-m-more').getAttribute('aria-expanded'), 'true');
    assert.equal(w.document.activeElement, $('#m-rm-edit'));
    w.forceCloseRmenu();
    assert.equal(w.document.activeElement, $('#btn-m-more'));
    assert.equal($('#btn-m-more').getAttribute('aria-expanded'), 'false');
    $('#btn-m-more').click(); $('#m-rm-del').click();
    assert.equal($('#m-rmenu').classList.contains('on'), true);
    assert.equal($('#m-rm-del').classList.contains('armed'), true);
    $('#btn-m-back').click(); await pause(20);
    assert.equal($('#m-rm-del').classList.contains('armed'), false);
    assert.equal(calls.some(call => call.options.method === 'DELETE'), false);
    $('#m-scroll .card').click(); await pause(20); await waitFor(() => !$('#btn-m-more').disabled);
    $('#btn-m-more').click(); $('#m-rm-edit').click();
    const editor = $('#editor-m'); assert.ok(editor);
    editor.value += '\nUnsaved draft';
    touch($('#m-reader-body'), 'touchstart', 5);
    touch($('#m-reader-body'), 'touchmove', 165); touch($('#m-reader-body'), 'touchend', 165);
    await pause(200); assert.equal(panel.style.transform, ''); assert.equal($('#editor-m'), editor);
    media.matches = false; mediaListeners.forEach(fn => fn());
    assert.equal($('#main #editor-m'), editor); assert.match(editor.value, /Unsaved draft/);
    media.matches = true; mediaListeners.forEach(fn => fn());
    assert.equal($('#m-reader-body #editor-m'), editor); assert.match(editor.value, /Unsaved draft/);
    $('#btn-m-back').click(); assert.equal($('#m-reader-shell').classList.contains('on'), true);
    assert.equal($('#editor-m'), editor); assert.equal(w.parseHash().view, 'doc');
    editor.value = '# A\nOriginal body'; $('#btn-cancel-m').click();
    await waitFor(() => $('#m-reader-body .article'));
    $('#btn-m-back').click(); await pause(20);
    w.setRoute('doc', 'file.pdf'); await waitFor(() => $('#m-reader-body a[download]'));
    assert.equal($('#btn-m-more').disabled, true); assert.equal($('#btn-m-share').disabled, true);
    $('#btn-m-back').click(); await pause(20);
    media.matches = false; mediaListeners.forEach(fn => fn());
    assert.equal($('#m-root').hasAttribute('hidden-m'), true);
    assert.equal($('#m-brand').hasAttribute('hidden-m'), true);
    media.matches = true; mediaListeners.forEach(fn => fn());
    assert.equal($('#m-root').hasAttribute('hidden-m'), false);
    assert.equal($('#m-brand').hasAttribute('hidden-m'), false);
    assert.ok($('#m-scroll .card'));
    w.setRoute('search', '不存在的笔记'); await pause(20);
    assert.equal($('#m-title').textContent, '搜索');
    assert.match($('#m-sub').textContent, /0 篇命中/);
    assert.equal($('#m-chips').style.display, 'none');
    assert.match($('#m-scroll').textContent, /没有找到/);
    // 顶栏中间品牌；分类抽屉保留明确关闭，不重复显示品牌区
    assert.equal($('#m-brand').textContent, 'Atlas');
    assert.equal($('.m-drawer-brand'), null);
    assert.equal($('#btn-nav-close').getAttribute('aria-label'), '关闭分类');
    // 详情页：顶栏无标题，分享按钮双状态，更多菜单不含取消分享
    assert.equal($('.m-reader-shell .rbar .t'), null);
    assert.equal($('#m-rm-revoke'), null);
    // 我的页：退出登录在账户卡内，操作分组已移除
    w.setRoute('all'); await pause(20);
    w.openMe(); await pause(20);
    assert.ok($('#m-me-body .m-profile .m-logout'), '退出登录应在账户卡内');
    assert.equal($('#m-me-body [data-act="create"]'), null, '操作分组应已移除');
    assert.equal($('#m-me-body [data-act="random"]'), null);
    assert.equal($('#m-me-body .m-grp:last-of-type').textContent.trim(), '最近浏览');
    touch($('#m-me-body'), 'touchstart', 5);
    touch($('#m-me-body'), 'touchmove', 220); touch($('#m-me-body'), 'touchend', 220);
    await pause(200); assert.equal($('#m-mepage').classList.contains('on'), false);
    // 双列瀑布流：按列表顺序最短列贪心，首屏先左右分列（而非左列从上堆到底）
    const grid = $('#m-scroll .m-masonry');
    const masonryCards = grid.masonry;
    assert.equal(masonryCards.length, 2);
    masonryCards.forEach((card, i) => Object.defineProperty(card, 'offsetHeight', { value: i === 0 ? 300 : 100, configurable: true }));
    w.layoutMasonry(grid, masonryCards);
    assert.equal(grid.children[0].children[0], masonryCards[0]);
    assert.equal(grid.children[1].children[0], masonryCards[1], '第二张应进右列');
    const mutations = [];
    const observer = new w.MutationObserver(records => mutations.push(...records));
    observer.observe(grid, { childList: true, subtree: true });
    w.layoutMasonry(grid, masonryCards); await pause(10);
    assert.equal(mutations.length, 0, 'unchanged layout must not reinsert cards or restart images/animations');
    let layouts = 0;
    const originalLayout = w.layoutMasonry;
    w.layoutMasonry = (...args) => { layouts++; return originalLayout(...args); };
    for (let i = 0; i < 20; i++) w.scheduleMasonry(grid);
    await pause(30); assert.equal(layouts, 1, 'image bursts must share one pending frame');
    assert.equal(mutations.length, 0);
    layouts = 0;
    w.dispatchEvent(new w.Event('resize')); await pause(30);
    assert.equal(layouts, 0, 'height-only viewport changes must not rearrange masonry');
    observer.disconnect(); w.layoutMasonry = originalLayout;
    grid.style.setProperty('--masonry-columns', '1');
    w.layoutMasonry(grid, masonryCards);
    assert.equal(grid.children[0].children.length, masonryCards.length);
    masonryCards.forEach((card, i) => assert.equal(grid.children[0].children[i], card, 'narrow single column preserves original list order'));
    assert.equal(grid.children[1].children.length, 0);
    grid.style.setProperty('--masonry-columns', '2'); w.layoutMasonry(grid, masonryCards);
    // 刷新按钮：点击后重新拉取卡片，结束后恢复可点
    const refreshBtn = $('#btn-nav-refresh');
    const cardCallsBefore = calls.filter(call => call.url === '/api/cards').length;
    refreshBtn.click();
    assert.equal(refreshBtn.classList.contains('on'), true, '刷新中按钮应显示加载态');
    assert.equal(refreshBtn.disabled, true);
    await waitFor(() => !refreshBtn.disabled);
    assert.ok(calls.filter(call => call.url === '/api/cards').length > cardCallsBefore);
    assert.equal(refreshBtn.classList.contains('on'), false);
    assert.deepEqual(errors, []);
    console.log('PASS: mobile swipe direction/origin/cancel/multitouch/resize/editor, navigation trail and scroll restore, drawer/me, dirty back, PDF, breakpoint, topbar/share');
  } finally { dom.window.close(); }
}

(async () => { await serverTests(); await frontendTests(); await mobileFrontendTests(); })().catch(error => { console.error(error); process.exitCode = 1; });
