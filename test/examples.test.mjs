import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EXAMPLES } from '../examples/build.mjs';
import { capture } from '../src/proc.mjs';
import { bangkok, check, fingerprint, project } from './helpers.mjs';

const hasPytest = ['python', 'python3'].some((file) => capture(file, ['-m', 'pytest', '--version']) !== null);
const skip = {
  case: process.platform === 'linux' && 'this file system is case-sensitive already',
  runtime: parseInt(process.versions.node, 10) < 22 && 'needs a newer Node.js than the one in the example',
  order: !hasPytest && 'needs pytest',
};
const expected = {
  timezone: ['timezone'],
  env: ['env:PRICE_FORMAT'],
  case: ['case:test/card.test.js:3'],
  checkout: ['file:settings.local.json'],
  install: ['install'],
  runtime: ['runtime:20'],
  order: ['order:reverse'],
};

for (const [name, example] of Object.entries(EXAMPLES)) {
  test(`example ${name}: names the one cause and changes nothing`, { skip: skip[name] }, async (t) => {
    const dir = project(t, example);
    const before = fingerprint(dir);
    const report = await check(dir, name === 'timezone' ? bangkok() : {});
    assert.equal(report.verdict, name === 'order' ? 'possible' : 'found', JSON.stringify(report.notes));
    assert.equal(report.causes.length, 1);
    const [cause] = report.causes;
    assert.deepEqual(cause.changes.map((change) => change.id), expected[name]);
    assert.equal(cause.proven, true);
    assert.deepEqual([cause.with, cause.without], [{ runs: 2, failed: 2 }, { runs: 2, passed: 2 }]);
    assert.ok(cause.failures.length > 0);
    if (name === 'order') {
      assert.equal(cause.suspect, true);
      assert.deepEqual(cause.pollution.polluters, ['test_shop.py::test_sale_for_everyone']);
    }
    assert.equal(fingerprint(dir), before, 'the original folder changed');
  });
}
