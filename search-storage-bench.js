'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const source = path.resolve(process.env.ATLAS_BENCH_SOURCE || __dirname);
const createKnowledge = require(path.join(source, 'knowledge'));
const createCache = require(path.join(source, 'note-cache'));
const directoryEntries = require(path.join(source, 'search-directory'));
const vault = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-storage-bench-'));
const notes = path.join(vault, 'notes');
function timed(fn) {
  const start = performance.now();
  fn();
  return Number((performance.now() - start).toFixed(3));
}

try {
  fs.mkdirSync(notes);
  const text = '复核文档、数据质量和检索结果。Record 1234\n'.repeat(760);
  for (let i = 0; i < 400; i++) {
    fs.writeFileSync(path.join(notes, i + '.md'), '# 项目 ' + i + '\n' + text + '\n尾部标记' + i);
  }
  const kb = createKnowledge(vault);
  const cold = timed(() => assert.equal(kb.search('项目').length, 400));
  const next = timed(() => assert.equal(kb.search('正文缺失').length, 0));
  const ascii = timed(() => assert.equal(kb.search('record').length, 400));

  const file = path.join(notes, 'image.md');
  fs.writeFileSync(file, '# 图\n正文 data:image/png;base64,' + 'A'.repeat(8 << 20) + '\n末尾');
  const cache = createCache();
  const image = timed(() => assert.equal(cache.readSearch(file).searchContent, '# 图\n正文 [图片]\n末尾'));

  for (let i = 400; i < 4000; i++) fs.writeFileSync(path.join(notes, i + '.md'), 'some text');
  function scan() {
    let count = 0, lstats = 0;
    for (const entry of directoryEntries(notes, true)) {
      let stat = entry;
      if (entry.ino === undefined) {
        stat = fs.lstatSync(path.join(notes, entry.name));
        lstats++;
      }
      if (stat.isFile()) count++;
    }
    assert.equal(count, 4001);
    return lstats;
  }
  const jsLstats = scan();
  const scans = Array.from({ length: 15 }, () => timed(scan)).sort((a, b) => a - b);
  console.log(JSON.stringify({ cold, next, ascii, image, scan: scans[7], jsLstats }));
} finally {
  fs.rmSync(vault, { recursive: true, force: true });
}
