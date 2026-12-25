import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { capture } from './proc.mjs';
import { isGenerated } from './repo.mjs';

/**
 * A zero-width character put in front of a file name that Linux would not find, so nothing here
 * finds it either. The extension stays, because tools treat files differently by extension, and
 * error messages still read the way they do in CI.
 */
export const MISSING = '\u2060';

const TOOL_CACHES = new Set(['.cache', '.vite', '.vite-temp', '.vitest']);
const inside = (parent, child) => {
  const relative = path.relative(parent, child);
  return relative && !relative.startsWith('..') && !path.isAbsolute(relative) ? relative : null;
};

async function eachLimit(items, limit, work) {
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) await work(items[next++]);
    }),
  );
}

/** Creates throwaway copies of the repository. The original folder is only ever read. */
export class Sandbox {
  constructor(repo) {
    this.repo = repo;
    this.base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'why-red-')));
    this.links = new Map(); // copy directory -> links created in it
    this.count = 0;
    this.gitDir = this.#makeGitDir();
  }

  /** A small .git that borrows objects from the original, for tests that call git. */
  #makeGitDir() {
    const target = path.join(this.base, 'git-template');
    if (capture('git', ['clone', '-q', '--shared', '--no-checkout', this.repo.root, target]) === null) return null;
    const dir = path.join(target, '.git');
    fs.rmSync(path.join(dir, 'hooks'), { recursive: true, force: true });
    if (fs.existsSync(this.repo.indexPath)) fs.copyFileSync(this.repo.indexPath, path.join(dir, 'index'));
    return dir;
  }

  /** Copy the working tree, then apply `checkout` and `casing` changes to the copy. */
  async copy({ checkout = [], casing = [] } = {}) {
    const { root } = this.repo;
    const dir = path.join(this.base, `run-${++this.count}`);
    fs.mkdirSync(dir);
    this.links.set(dir, []);

    const dropped = new Set(checkout.filter((c) => c.type === 'untracked' || c.type === 'ignored').map((c) => c.path));
    const extra = this.repo.changes.filter((c) => c.type === 'untracked' || c.type === 'ignored').map((c) => c.path);
    const files = [...new Set([...this.repo.tracked, ...extra])].filter((file) => !dropped.has(file));
    await eachLimit(files, 32, async (file) => {
      const from = path.join(root, file);
      const to = path.join(dir, file);
      let stat;
      try {
        stat = await fs.promises.lstat(from);
      } catch {
        return; // deleted locally
      }
      await fs.promises.mkdir(path.dirname(to), { recursive: true });
      if (stat.isFile()) {
        await fs.promises.copyFile(from, to, fs.constants.COPYFILE_FICLONE);
      } else {
        await fs.promises.cp(from, to, {
          recursive: true,
          verbatimSymlinks: true,
          filter: (source) => !isGenerated(path.relative(root, source).split(path.sep).join('/')),
        });
      }
    });

    for (const change of checkout) {
      if (change.type !== 'modified' && change.type !== 'deleted') continue;
      const content = this.repo.committedFile(change.path);
      const to = path.join(dir, change.path);
      fs.mkdirSync(path.dirname(to), { recursive: true });
      if (content) fs.writeFileSync(to, content);
    }
    for (const { file, literal } of casing) {
      const to = path.join(dir, file);
      if (!fs.existsSync(to)) continue;
      const text = fs.readFileSync(to, 'utf8');
      const name = Math.max(literal.lastIndexOf('/'), 0) + 1;
      fs.writeFileSync(to, text.replaceAll(literal, literal.slice(0, name) + MISSING + literal.slice(name)));
    }
    if (this.gitDir) fs.cpSync(this.gitDir, path.join(dir, '.git'), { recursive: true });
    return dir;
  }

  /** Make the packages installed under `from` available in the copy, without copying them. */
  linkModules(from, dir) {
    const packages = this.repo.tracked
      .filter((file) => path.posix.basename(file) === 'package.json')
      .map((file) => path.posix.dirname(file));
    for (const relative of new Set(['.', ...packages])) {
      const source = path.join(from, relative, 'node_modules');
      const target = path.join(dir, relative, 'node_modules');
      if (!fs.existsSync(source) || fs.existsSync(target)) continue;
      fs.mkdirSync(target, { recursive: true });
      this.#linkEntries(source, target, from, dir);
    }
  }

  #linkEntries(source, target, from, dir) {
    for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
      if (TOOL_CACHES.has(entry.name)) continue;
      const original = path.join(source, entry.name);
      const link = path.join(target, entry.name);
      if (entry.isFile()) {
        fs.copyFileSync(original, link);
      } else if (entry.name.startsWith('@') && entry.isDirectory()) {
        fs.mkdirSync(link);
        this.#linkEntries(original, link, from, dir);
      } else {
        let real;
        try {
          real = fs.realpathSync.native(original);
        } catch {
          continue; // broken link
        }
        // A workspace package must resolve to its copy, not to the original source.
        const relative = inside(from, real);
        const workspace = relative && !relative.split(path.sep).includes('node_modules');
        fs.symlinkSync(workspace ? path.join(dir, relative) : real, link, 'junction');
        this.links.get(dir).push(link);
      }
    }
  }

  /** Delete one copy. Links go first, so nothing can be deleted through them. */
  remove(dir) {
    for (const link of this.links.get(dir) ?? []) {
      try {
        fs.unlinkSync(link);
      } catch (error) {
        if (error.code === 'ENOENT') continue;
        try {
          fs.rmdirSync(link);
        } catch {
          return; // leave the copy behind rather than risk following a link
        }
      }
    }
    this.links.delete(dir);
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      // A process may still hold a file. The system temp cleaner gets it later.
    }
  }

  dispose() {
    for (const dir of [...this.links.keys()]) this.remove(dir);
    if (this.links.size) return;
    try {
      fs.rmSync(this.base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      // See remove().
    }
  }
}
