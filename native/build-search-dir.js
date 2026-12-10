'use strict';
// Optional accelerator. No network or toolchain installation; other platforms
// use the portable scanner. An explicit build should surface compiler errors.
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const linux = process.platform === 'linux';
if (!linux && process.platform !== 'darwin') process.exit(0);
const include = path.resolve(path.dirname(process.execPath), '../include/node');
const out = path.join(__dirname, 'build', linux ? 'linux-' + process.arch : process.arch);
fs.mkdirSync(out, { recursive: true });
const temp = path.join(out, 'search-dir-' + process.pid + '.node');
try {
  const flags = linux ? ['-shared', '-fPIC', '-ffp-contract=off'] : ['-bundle', '-undefined', 'dynamic_lookup',
    '-arch', process.arch === 'x64' ? 'x86_64' : process.arch];
  const source = linux ? 'search-dir-linux.c' : 'search-dir.c';
  const build = spawnSync('cc', ['-O2', '-Wall', '-Wextra', '-Wno-unused-parameter', ...flags,
    '-I', include, path.join(__dirname, source), '-o', temp], { stdio: 'inherit' });
  if (build.status !== 0) throw build.error || Error('Compiler failed');
  fs.renameSync(temp, path.join(out, 'search-dir.node'));
} finally {
  fs.rmSync(temp, { force: true });
}
