import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { capture, prependPath } from './proc.mjs';

const WIN = process.platform === 'win32';
const DIST = 'https://nodejs.org/dist';
const cacheRoot = () =>
  process.env.WHY_RED_CACHE ??
  path.join(process.env.XDG_CACHE_HOME ?? path.join(os.homedir(), '.cache'), 'why-red');

const parts = (version) => String(version).replace(/^v/, '').split('.');

/** True when `actual` (24.1.0) is what `spec` (24, 24.x, v24.1.0) asks for. */
export function satisfies(actual, spec) {
  const have = parts(actual);
  return parts(spec).every((part, i) => part === 'x' || part === '*' || part === have[i]);
}

export function localNode(env) {
  return capture(WIN ? 'node.exe' : 'node', ['-p', 'process.versions.node'], { env })?.trim() ?? null;
}

let index;
async function nodeIndex() {
  index ??= fetch(`${DIST}/index.json`, { signal: AbortSignal.timeout(20_000) }).then((response) => {
    if (!response.ok) throw new Error(`nodejs.org answered ${response.status}`);
    return response.json();
  });
  return index;
}

/** Pick the release a setup-node version string means, from the nodejs.org release list. */
export function pickNode(spec, releases) {
  const wanted = String(spec).trim();
  const first = (test) => releases.find(test)?.version.slice(1) ?? null;
  if (/^(latest|node|current)$/i.test(wanted) || /^>=\s*[\d.]+$/.test(wanted)) return first(() => true);
  if (/^lts\/\*$/i.test(wanted)) return first((release) => release.lts);
  const codename = /^lts\/([a-z]+)$/i.exec(wanted)?.[1].toLowerCase();
  if (codename) return first((release) => String(release.lts).toLowerCase() === codename);
  const range = /^([\^~]?)v?(\d+(?:\.(?:\d+|x|\*)){0,2})$/.exec(wanted);
  if (!range) return null;
  const keep = range[1] === '^' ? 1 : range[1] === '~' ? 2 : 3;
  return first((release) => satisfies(release.version, range[2].split('.').slice(0, keep).join('.')));
}

export const resolveNode = async (spec) => pickNode(spec, await nodeIndex());

/** Download an official Node.js build once, check its SHA-256, and return the folder with its binaries. */
export async function fetchNode(version) {
  const name = `node-v${version}-${WIN ? 'win' : process.platform}-${process.arch}`;
  const home = path.join(cacheRoot(), name);
  const bin = WIN ? home : path.join(home, 'bin');
  if (fs.existsSync(path.join(bin, WIN ? 'node.exe' : 'node'))) return bin;

  const archive = `${name}.${WIN ? 'zip' : 'tar.gz'}`;
  const get = async (file) => {
    const response = await fetch(`${DIST}/v${version}/${file}`, { signal: AbortSignal.timeout(300_000) });
    if (!response.ok) throw new Error(`${file}: nodejs.org answered ${response.status}`);
    return Buffer.from(await response.arrayBuffer());
  };
  const [sums, data] = await Promise.all([get('SHASUMS256.txt'), get(archive)]);
  const expected = sums.toString().split('\n').find((line) => line.endsWith(`  ${archive}`))?.split(' ')[0];
  if (crypto.createHash('sha256').update(data).digest('hex') !== expected) {
    throw new Error(`${archive}: checksum does not match`);
  }
  fs.mkdirSync(cacheRoot(), { recursive: true });
  const work = fs.mkdtempSync(path.join(cacheRoot(), 'download-'));
  try {
    fs.writeFileSync(path.join(work, archive), data);
    // Git for Windows puts a tar without zip support first in PATH.
    const tar = WIN ? path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe') : 'tar';
    const result = spawnSync(tar, ['-xf', archive], { cwd: work, windowsHide: true, encoding: 'utf8' });
    if (result.status !== 0) throw new Error(`could not unpack ${archive}: ${result.stderr}`);
    if (!fs.existsSync(home)) fs.renameSync(path.join(work, name), home);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
  return bin;
}

const venvBin = (dir) => path.join(dir, WIN ? 'Scripts' : 'bin');

/** The Python that would run the tests here: the project's virtual environment, or the one in PATH. */
export function findPython(root, env) {
  const candidates = ['.venv', 'venv']
    .map((name) => path.join(root, name))
    .filter((dir) => fs.existsSync(path.join(dir, 'pyvenv.cfg')))
    .map((dir) => ({ venv: dir, file: path.join(venvBin(dir), WIN ? 'python.exe' : 'python') }));
  for (const candidate of [...candidates, { file: 'python' }, { file: 'python3' }]) {
    // Through the shell, because version managers on Windows install python.bat instead of an .exe.
    const command = `"${candidate.file}" -c "import platform, sys; print(sys.executable); print(platform.python_version())"`;
    const [file, version] = capture(command, [], { env, shell: true })?.trim().split(/\r?\n/) ?? [];
    if (version) return { ...candidate, file, version };
  }
  return null;
}

export function useVenv(env, dir) {
  prependPath(env, venvBin(dir));
  env.VIRTUAL_ENV = dir;
  delete env.PYTHONHOME;
}

/** Create a virtual environment. Another Python version needs uv, which can download it. */
export function makeVenv(dir, python, version, env) {
  if (version && !/^[\w.@+-]+$/.test(version)) throw new Error(`cannot tell which Python "${version}" means`);
  const options = { env, encoding: 'utf8', windowsHide: true, shell: true };
  if (version && spawnSync('uv --version', options).status !== 0) {
    throw new Error(`testing Python ${version} needs uv (https://docs.astral.sh/uv/)`);
  }
  const command = version ? `uv venv -q --seed --python ${version} "${dir}"` : `"${python.file}" -m venv "${dir}"`;
  const result = spawnSync(command, options);
  if (result.status !== 0) throw new Error((result.stderr || result.stdout || 'venv failed').trim().split('\n').at(-1));
}

/** { package: version } for a Python interpreter. */
export function pythonPackages(file, env) {
  const script =
    'import json, importlib.metadata as m; print(json.dumps({(d.metadata["Name"] or "").lower().replace("_", "-"): d.version for d in m.distributions()}))';
  try {
    return JSON.parse(capture(file, ['-c', script], { env }));
  } catch {
    return {};
  }
}

export const venvPython = (dir) => path.join(venvBin(dir), WIN ? 'python.exe' : 'python');
