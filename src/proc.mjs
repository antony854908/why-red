import { spawn, spawnSync } from 'node:child_process';
import path from 'node:path';

const WIN = process.platform === 'win32';
const MAX_OUTPUT = 4_000_000;

/** Environment for child processes, without what npx, npm or a parent test runner added. */
export function cleanEnv(source = process.env) {
  const env = {};
  for (const [key, value] of Object.entries(source)) {
    if (/^npm_/i.test(key) || key === 'INIT_CWD' || key === 'NODE_TEST_CONTEXT') continue;
    // Windows treats Path and PATH as one variable, a plain object does not.
    env[WIN && key.toUpperCase() === 'PATH' ? 'PATH' : key] = value;
  }
  return env;
}

export function prependPath(env, dir) {
  env.PATH = env.PATH ? `${dir}${path.delimiter}${env.PATH}` : dir;
}

const running = new Set();

function killTree(child) {
  if (WIN) {
    spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
    return;
  }
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    child.kill('SIGKILL');
  }
}

/** Stop everything runShell started, for when why-red itself is interrupted. */
export function killRunning() {
  running.forEach(killTree);
}

/** Run a shell command. Resolves with { code, output, timedOut, aborted, ms }, never rejects. */
export function runShell(command, { cwd, env, timeoutMs, signal }) {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve({ code: 1, output: '', timedOut: false, aborted: true, ms: 0 });
      return;
    }
    const started = Date.now();
    const child = spawn(command, {
      cwd,
      env,
      shell: true,
      windowsHide: true,
      detached: !WIN,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    running.add(child);
    let output = '';
    let timedOut = false;
    let aborted = false;
    const onAbort = () => {
      aborted = true;
      killTree(child);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();
    const collect = (chunk) => {
      output += chunk;
      if (output.length > MAX_OUTPUT) output = output.slice(-MAX_OUTPUT / 2);
    };
    child.stdout.setEncoding('utf8').on('data', collect);
    child.stderr.setEncoding('utf8').on('data', collect);
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
    }, timeoutMs);
    const done = (code) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      running.delete(child);
      resolve({ code, output, timedOut, aborted, ms: Date.now() - started });
    };
    child.on('error', (error) => {
      output += String(error);
      done(127);
    });
    child.on('close', (code) => done(code ?? 1));
  });
}

/** Run a program without a shell and return stdout, or null when it fails. */
export function capture(file, args, options = {}) {
  const result = spawnSync(file, args, {
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 256 * 1024 * 1024,
    ...options,
  });
  return result.status === 0 ? result.stdout : null;
}
