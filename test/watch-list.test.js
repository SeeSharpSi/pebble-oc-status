'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

test('watch list parser rejects malformed, truncated, and out-of-order frames', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-status-watch-list-'));
  const executable = path.join(temp, 'watch-list-test');
  try {
    const build = spawnSync('cc', [
      '-std=c99', '-Wall', '-Wextra', '-Werror',
      path.join(__dirname, 'watch-list-harness.c'), '-o', executable
    ], { encoding: 'utf8' });
    assert.equal(build.status, 0, `compile failed:\n${build.stderr}`);
    const result = spawnSync(executable, [], { encoding: 'utf8' });
    assert.equal(result.status, 0, `harness failed:\n${result.stderr}`);
    assert.match(result.stdout, /watch list protocol harness passed/);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});
