// Small checks of lib/ functions on their own. Run: node test/unit.test.js
const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teaserr-unit-'));
process.env.CONFIG_DIR = dir;
const { writeJsonFile } = require('../lib/config');

(async () => {
  // Two saves of one file at once (a settings save and a list delete): the
  // later call wins, whole, never the earlier one or a mix of both.
  const file = path.join(dir, 'settings.json');
  const long = { a: 'x'.repeat(200000) };
  const short = { b: 1 };
  for (let i = 0; i < 20; i++) {
    await Promise.all([writeJsonFile(file, long), writeJsonFile(file, short)]);
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), short, `round ${i}: the earlier save won`);
  }
  assert.deepEqual(fs.readdirSync(dir), ['settings.json'], 'no temporary file left');
  // A write that fails leaves no temporary file behind (it may hold the API key)
  fs.mkdirSync(path.join(dir, 'taken'));
  await assert.rejects(writeJsonFile(path.join(dir, 'taken'), short));
  assert.deepEqual(fs.readdirSync(dir).sort(), ['settings.json', 'taken'], 'a failed write left its temporary file');
  // ...and the error is the write's, even when removing the temporary file fails too
  const fsp = require('node:fs/promises');
  const rm = fsp.rm;
  let rms = 0;
  fsp.rm = async () => { rms += 1; throw Object.assign(new Error('rm failed'), { code: 'EACCES' }); };
  await assert.rejects(writeJsonFile(path.join(dir, 'taken'), short), (e) => e.code === 'EISDIR');
  fsp.rm = rm;
  assert.equal(rms, 1, 'the cleanup never ran');
  console.log('unit test: all passed');
})().catch((e) => {
  console.error('unit test FAILED:', e.message);
  process.exitCode = 1;
}).finally(() => fs.rmSync(dir, { recursive: true, force: true }));
