'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const createCache = require('./note-cache');
const createKnowledge = require('./knowledge');

(async () => {
  const vault = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-search-index-'));
  const folder = path.join(vault, 'notes', '工作');
  const other = path.join(vault, 'notes', '归档');
  try {
    fs.mkdirSync(folder, { recursive: true });
    fs.mkdirSync(other);
    const text = '# Notes 😀\n' + '资料 Mixed case\n'.repeat(400);
    const sameTime = new Date(1700000000000);
    for (let i = 1; i <= 12; i++) {
      const file = path.join(folder, i + '.md');
      fs.writeFileSync(file, text + '末行' + i + 'X');
      fs.utimesSync(file, sameTime, sameTime);
    }
    fs.writeFileSync(path.join(other, 'other.md'), '归档内容');
    const cache = createCache(0, 65536);
    const kb = createKnowledge(vault, { roots: ['工作'], noteCache: cache });
    const all = kb.search('资料');
    assert.deepEqual(all.map(hit => hit.relPath), Array.from({ length: 12 }, (_, i) => '工作/' + (i + 1) + '.md'));
    all[0].snippets[0] = 'modified by caller';
    assert.equal(kb.search('资料')[0].snippets[0], '资料 Mixed case');
    let loads = 0;
    const readSearch = cache.readSearch;
    cache.readSearch = (...args) => { loads++; return readSearch(...args); };
    assert.equal(kb.search('资料').length, 12);
    assert.equal(kb.search('路径不存在').length, 0);
    assert.equal(loads, 0, 'repeated query and definitively absent pairs need no reload after text eviction');
    assert.equal(kb.search('末行2x MiXeD')[0].relPath, '工作/2.md');
    for (const query of ['料', '😀', 'tes', 'mixed CASE']) assert.equal(kb.search(query).length, 12);
    const restricted = createKnowledge(vault, { roots: ['归档'], noteCache: cache });
    assert.equal(restricted.search('资料').length, 0);
    assert.equal(createKnowledge(vault, { noteCache: cache, maxReadBytes: 32 }).search('资料').length, 0);

    const entries = require('./search-directory')(folder, true);
    if (process.env.ATLAS_TEST_NATIVE_METADATA === '1') assert.ok(entries.every(e => e.ino !== undefined));
    for (const entry of entries.filter(e => e.ino !== undefined)) {
      const stat = fs.lstatSync(path.join(folder, entry.name));
      for (const field of ['dev', 'ino', 'size', 'mtimeMs', 'ctimeMs']) assert.equal(entry[field], stat[field]);
    }
    let checked = 0;
    const peek = cache.peekSearch;
    cache.peekSearch = (...args) => { checked++; return peek(...args); };
    const aborted = new AbortController();
    const batch = [kb.searchAsync('资料'), kb.searchAsync('missing'), kb.searchAsync('CASE', aborted.signal)];
    aborted.abort();
    const outcomes = await Promise.allSettled(batch);
    assert.equal(outcomes[0].value.length, 12);
    assert.equal(outcomes[1].value.length, 0);
    assert.equal(outcomes[2].reason.name, 'AbortError');
    assert.equal(checked, 12, 'a batch validates each in-scope file once');
    cache.peekSearch = peek;

    const file = path.join(folder, '1.md');
    fs.writeFileSync(file + '.new', text + '新词1X');
    fs.utimesSync(file + '.new', sameTime, sameTime);
    fs.renameSync(file + '.new', file);
    assert.equal(kb.search('末行1X').length, 0);
    assert.equal((await kb.searchAsync('新词1X'))[0].relPath, '工作/1.md');
    const large = path.join(other, 'blocks.md');
    // Split a multi-byte code point across the scratch-buffer boundary.
    const largeText = 'a'.repeat(128 * 1024 - 1) + '😀第二块';
    fs.writeFileSync(large, largeText);
    const version = fs.statSync(large);
    assert.equal(cache.readCurrent(large, version), largeText);
    fs.writeFileSync(large, '');
    assert.equal(cache.readCurrent(large, version), null);
    assert.equal(cache.readCurrent(large, fs.statSync(large)), '');
    const fresh = fs.statSync(file);
    const seeded = createCache();
    seeded.primeSearch(file, fresh, fs.readFileSync(file, 'utf8'));
    assert.equal(seeded.peekSearch(file, fresh).lower.includes('新词1x'), true);
    fs.writeFileSync(file, '# 新内容');
    assert.equal(seeded.peekSearch(file, fs.statSync(file)), null);
    const expanded = path.join(folder, 'unicode.md');
    fs.writeFileSync(expanded, '# İSTANBUL\nFoo & Bar\n BAR 后缀 \nfoo again\nfoo fourth');
    const found = kb.search('bar FOO');
    assert.deepEqual(found[0].snippets, ['Foo & Bar', 'BAR 后缀', 'foo again']);
    fs.writeFileSync(expanded, '# NEW\nFoo & Bar\n BAR 后缀 \nfoo again\nfoo fourth');
    assert.deepEqual(kb.search('foo BAR')[0].snippets, found[0].snippets);
    assert.deepEqual(kb.search('foo BAR'), await kb.searchAsync('foo BAR'));
    const coldDir = path.join(vault, 'notes', 'cold');
    fs.mkdirSync(coldDir);
    const coldFile = path.join(coldDir, 'cold.md');
    const padding = 'ordinary text\n'.repeat(1400);
    for (const content of [
      '# İ 标题\r\n' + padding + '数据123 😀\n第2个数据\n 第3个数据 \n第4个数据',
      '\ufeff首行\n#\n\n多行标题\n' + padding + '数据123',
      padding + '数据123' + '😀'.repeat(200),
      '# 数据123\u2028其他内容\n' + padding,
      Buffer.concat([Buffer.from('# 文档\n' + padding), Buffer.from([0xff, 0xc3]), Buffer.from('数据123')]),
    ]) {
      fs.writeFileSync(coldFile, content);
      const referenceCache = createCache();
      const fullRead = referenceCache.readSearch;
      referenceCache.readSearch = (file, st) => fullRead(file, st);
      const reference = createKnowledge(vault, { roots: ['cold'], noteCache: referenceCache });
      for (const firstQuery of ['数据', '数据 123', '缺失', '123']) {
        const cache = createCache();
        const kb = createKnowledge(vault, { roots: ['cold'], noteCache: cache });
        for (const q of [firstQuery, firstQuery, 'ordinary', '数据']) {
          assert.deepEqual(kb.search(q), reference.search(q));
        }
      }
    }
    fs.writeFileSync(coldFile, '# 文档\n' + padding + '索引001\n索引002');
    const rawCache = createCache();
    const indexed = createKnowledge(vault, { roots: ['cold'], noteCache: rawCache });
    assert.equal(indexed.search('索引001').length, 1);
    const coldVersion = fs.statSync(coldFile);
    assert.ok(Buffer.isBuffer(rawCache.peekSearch(fs.realpathSync(coldFile), coldVersion).raw));
    for (const [query, count] of [['索引002', 1], ['索引003', 0], ['未写', 0], ['未写123', 0], ['索引', 1]]) {
      assert.equal(indexed.search(query).length, count);
    }
    assert.equal(indexed.search('Ordinary').length, 1);
    assert.ok(rawCache.peekSearch(fs.realpathSync(coldFile), coldVersion).lower.includes('ordinary'));
    const uri = 'DaTa:ImAgE/svg+xml;BaSe64,' + '/a+9'.repeat(48000) + '===';
    const withImage = '# 图库😀\n' + uri + '后缀\naudio:data:audio/wav;base64,WA==\ndata:image/png;base64,?';
    fs.writeFileSync(coldFile, withImage);
    assert.equal(createCache().readSearch(coldFile).searchContent, withImage.replace(uri, '[图片]='));
    // A write via a hard link changes the file without changing its parent directory.
    const alias = path.join(vault, 'alias');
    fs.linkSync(coldFile, alias);
    const live = createKnowledge(vault, { roots: ['cold'] });
    assert.equal(live.search('后缀').length, 1);
    fs.writeFileSync(alias, withImage.replace('后缀', '更新'));
    assert.equal(live.search('后缀').length, 0);
    assert.equal(live.search('更新').length, 1);
    fs.renameSync(folder, folder + '-old');
    fs.symlinkSync(other, folder);
    assert.equal((await kb.searchAsync('归档内容')).length, 0);
    assert.equal((await kb.searchAsync('资料')).length, 0);
    await assert.rejects(kb.searchAsync('资料', AbortSignal.abort()), { name: 'AbortError' });
    console.log('PASS: evicted search previews, negative filters, substrings, stable ties, live replacements, scopes and cancellation');
  } finally {
    fs.rmSync(vault, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
