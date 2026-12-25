import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { capture } from './proc.mjs';

/** Folders that are rebuilt by tools, never copied and never reported as a difference. */
const GENERATED = new Set([
  '.git', 'node_modules', '.venv', 'venv', '__pycache__', '.pytest_cache', '.mypy_cache',
  '.ruff_cache', '.tox', '.turbo', '.cache', '.nyc_output', 'coverage',
]);

export const isGenerated = (relative) =>
  relative.split('/').some((part) => GENERATED.has(part)) || /(^|\/)(\.DS_Store|Thumbs\.db|\.coverage)$/.test(relative);

export class UsageError extends Error {}

export function openRepo(cwd) {
  const top = capture('git', ['rev-parse', '--show-toplevel'], { cwd });
  if (top === null) {
    throw new UsageError(`${cwd} is not inside a git repository. why-red compares your files with what git would check out in CI.`);
  }
  const root = fs.realpathSync.native(top.trim());
  const git = (...args) => capture('git', args, { cwd: root });
  const committed = git('ls-tree', '-r', '-z', '--name-only', 'HEAD');
  if (committed === null) throw new UsageError('This repository has no commits yet, so CI has nothing to check out.');

  const split = (text) => (text ?? '').split('\0').filter(Boolean);
  const changes = [];
  for (const entry of split(git('status', '--porcelain=v1', '-z', '--ignored', '--no-renames'))) {
    const code = entry.slice(0, 2);
    const file = entry.slice(3).replace(/\/$/, '');
    if (isGenerated(file)) continue;
    if (code === '??') changes.push({ type: 'untracked', path: file });
    else if (code === '!!') changes.push({ type: 'ignored', path: file });
    else if (code.includes('D')) changes.push({ type: 'deleted', path: file });
    else if (code[0] === 'A') changes.push({ type: 'untracked', path: file });
    else changes.push({ type: 'modified', path: file });
  }

  return {
    root,
    committed: split(committed),
    tracked: split(git('ls-files', '-z')),
    changes,
    head: git('rev-parse', 'HEAD').trim(),
    remote: (git('remote', 'get-url', 'origin') ?? '').trim(),
    indexPath: path.resolve(root, git('rev-parse', '--git-path', 'index').trim()),
    /** Content of a committed file as a checkout would write it. */
    committedFile(file) {
      const result = spawnSync('git', ['cat-file', '--filters', `HEAD:${file}`], {
        cwd: root, windowsHide: true, maxBuffer: 256 * 1024 * 1024,
      });
      return result.status === 0 ? result.stdout : null;
    },
  };
}
