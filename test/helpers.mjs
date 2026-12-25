import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildExample } from '../examples/build.mjs';
import { diagnose } from '../src/diagnose.mjs';

/** A machine in Bangkok, whatever machine the tests run on. */
export const bangkok = () => ({ env: { ...withoutCi(), TZ: 'Asia/Bangkok' }, localZone: 'Asia/Bangkok' });

export function withoutCi() {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (/^(CI|TZ|GITHUB_\w+|RUNNER_\w+)$/.test(key)) delete env[key];
  return env;
}

/** Build a repository in a temp folder that is removed after the test. */
export function project(t, example) {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'wr-test-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 5 }));
  return buildExample(example, path.join(base, 'repo'));
}

export const check = (cwd, options = {}) =>
  diagnose({ cwd, env: withoutCi(), localZone: 'UTC', repeat: 2, ...options });

/** Hash of every file below a folder, to prove nothing was touched. */
export function fingerprint(dir) {
  const hash = crypto.createHash('sha256');
  const visit = (folder) => {
    for (const entry of fs.readdirSync(folder, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const full = path.join(folder, entry.name);
      hash.update(path.relative(dir, full));
      if (entry.isDirectory()) visit(full);
      else if (entry.isFile()) hash.update(fs.readFileSync(full));
    }
  };
  visit(dir);
  return hash.digest('hex');
}

export const sandboxes = () => fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith('why-red-'));
