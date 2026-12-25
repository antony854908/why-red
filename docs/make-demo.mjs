// Draws docs/demo.svg from a real run:  node docs/make-demo.mjs
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { buildExample, EXAMPLES } from '../examples/build.mjs';

const dir = buildExample(EXAMPLES.timezone, path.join(import.meta.dirname, '..', 'examples', 'out', 'timezone'));
const { stdout, stderr } = spawnSync(process.execPath, [path.join(import.meta.dirname, '..', 'src', 'cli.mjs')], { cwd: dir, encoding: 'utf8' });
const all = ['$ npx why-red', ...stderr.trim().split('\n'), '', ...stdout.trim().split('\n').slice(2)];
// Leave out the stack of the assertion, the report keeps it.
const lines = all.filter((line) => !/^\s+\| +(at |\^|\+ actual)/.test(line)).filter((line, i, list) => line || list[i - 1]);

const escape = (text) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;');
const style = (line) =>
  /^\$/.test(line) ? 'c' : /^CAUSE/.test(line) ? 'r' : /like here/.test(line) ? 'g' : /like CI/.test(line) ? 'r'
  : /^(·|\s+\|)|temporary copies/.test(line) ? 'd' : /TZ=|\$env/.test(line) ? 'y' : 't';
const step = 21;
const height = lines.length * step + 44;
const rows = lines.map((line, i) => {
  const delay = (i < 6 ? i * 0.45 : 2.4 + (i - 6) * 0.05).toFixed(2);
  return `<text class="${style(line)}" x="24" y="${36 + i * step}" style="animation-delay:${delay}s" xml:space="preserve">${escape(line)}</text>`;
});
fs.writeFileSync(path.join(import.meta.dirname, 'demo.svg'), `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 880 ${height}" role="img" aria-label="why-red output">
<style>
text{font:14px ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;animation:in .2s both}
@keyframes in{from{opacity:0}}
@media (prefers-reduced-motion:reduce){text{animation:none}}
.t{fill:#d7dce2}.c{fill:#fff;font-weight:700}.d{fill:#929ba6}.r{fill:#ff8278;font-weight:700}.g{fill:#6fd08c;font-weight:700}.y{fill:#f2c14e}
</style>
<rect width="880" height="${height}" rx="10" fill="#15181c"/>
${rows.join('\n')}
</svg>
`);
