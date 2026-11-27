// Small checks of lib/ functions on their own. Run: node test/unit.test.js
const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reelseerr-unit-'));
process.env.CONFIG_DIR = dir;
const { writeJsonFile } = require('../lib/config');

(async () => {
  // Two saves of one file at once (a settings save and a list delete): one
  // whole file wins, never a mix of both or a failed rename.
  const file = path.join(dir, 'settings.json');
  const long = { a: 'x'.repeat(200000) };
  const short = { b: 1 };
  await Promise.all([writeJsonFile(file, long), writeJsonFile(file, short), writeJsonFile(file, long)]);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), long);
  assert.deepEqual(fs.readdirSync(dir), ['settings.json'], 'no temporary file left');
  console.log('unit test: all passed');
})().catch((e) => {
  console.error('unit test FAILED:', e.message);
  process.exitCode = 1;
}).finally(() => fs.rmSync(dir, { recursive: true, force: true }));
