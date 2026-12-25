/** Text for people. The JSON output carries the same facts for programs. */

const NAMES = {
  timezone: 'time zone', env: 'environment variables', case: 'file name case', checkout: 'files CI does not have',
  install: 'installed packages', runtime: 'runtime version', order: 'test order', combination: 'all of them together',
};

const powershell = (env) => process.platform === 'win32' && !env.SHELL && !env.MSYSTEM;

/** A command line that sets variables for one command, in the shell this runs in. */
export function withEnv(command, set, unset = [], usePowershell = powershell(process.env)) {
  const quote = (value) => (/^[\w./:@%+,-]+$/.test(value) ? value : `'${value.replaceAll("'", usePowershell ? "''" : `'\\''`)}'`);
  const names = [...Object.keys(set), ...unset];
  if (!names.length) return command;
  if (usePowershell) {
    const before = [
      ...Object.entries(set).map(([key, value]) => `$env:${key}='${value.replaceAll("'", "''")}'`),
      ...unset.map((key) => `$env:${key}=$null`),
    ];
    return `${before.join('; ')}; ${command}`;
  }
  const assignments = Object.entries(set).map(([key, value]) => `${key}=${quote(value)}`);
  const removed = unset.length ? ['env', ...unset.flatMap((key) => ['-u', key])] : [];
  return [...removed, ...assignments, command].join(' ');
}

/** The shortest command that shows the failure on this machine. */
export function reproduce(cause, command) {
  if (cause.pollution) {
    const { victim, polluters } = cause.pollution;
    return `python -m pytest ${[...polluters, victim].map((name) => (/[\s[\]]/.test(name) ? `"${name}"` : name)).join(' ')}`;
  }
  const changes = cause.atoms.map((atom) => atom.change);
  if (changes.every((change) => change.set || change.unset || change.args || change.nodeOptions)) {
    const set = Object.assign({}, ...changes.map((change) => change.set));
    const options = changes.map((change) => change.nodeOptions).filter(Boolean).join(' ');
    if (options) set.NODE_OPTIONS = options;
    return withEnv(command + changes.map((change) => change.args ?? '').join(''), set, changes.flatMap((change) => change.unset ?? []));
  }
  const kinds = cause.kind === 'combination' ? '' : ` --only ${cause.kind}`;
  return `npx why-red${kinds} -- ${command}`;
}

const list = (names, limit = 5) => [
  ...names.slice(0, limit).map((name) => `    ${name}`),
  ...(names.length > limit ? [`    and ${names.length - limit} more`] : []),
];

function causeLines(cause, report, color) {
  const lines = [];
  const title = cause.suspect ? 'POSSIBLE' : cause.proven ? 'CAUSE' : 'SOMETIMES';
  const paint = cause.suspect || !cause.proven ? color.yellow : color.red;
  lines.push(paint(`${title}: ${cause.changes.map((change) => change.label).join(' + ')}`));
  for (const change of cause.changes) {
    const name = cause.changes.length > 1 ? `${change.label}: ` : '';
    lines.push(`  ${name}here ${change.local}, in CI ${change.ci}`);
  }
  for (const entry of cause.packages ?? []) lines.push(`    ${entry.name}  here ${entry.local}, in CI ${entry.ci}`);
  const where = cause.phase === 'install' ? 'install step fails' : cause.phase === 'build' ? 'build step fails' : cause.timedOut ? 'hangs' : 'fails';
  lines.push('');
  lines.push(`  like here  passes ${cause.without.passed}/${cause.without.runs}`);
  lines.push(`  like CI    ${where} ${cause.with.failed}/${cause.with.runs}`);
  if (cause.matchesCi === true) lines.push(color.green('  The same test failed in CI.'));
  if (cause.matchesCi === false) lines.push('  CI reported a different test, so this is a separate problem.');
  if (cause.suspect) lines.push('  The order CI used is unknown, so this shows a weak spot, not proof.');
  if (cause.failures.length) lines.push('', '  Failing:', ...list(cause.failures));
  if (cause.pollution) {
    const { victim, polluters, alone } = cause.pollution;
    lines.push('', alone
      ? `  ${victim} fails when it runs alone. It relies on another test running first.`
      : `  ${victim} fails when it runs after ${polluters.join(', ')}.`);
  }
  if (cause.excerpt.length) lines.push('', ...cause.excerpt.map((line) => color.dim(`  | ${line}`)));
  lines.push('', '  Reproduce:', `    ${reproduce(cause, report.command)}`);
  lines.push('  Fix:', ...[...new Set(cause.changes.map((change) => `    ${change.fix}`))]);
  return lines;
}

export function palette(enabled) {
  const wrap = (code) => (text) => (enabled ? `\u001b[${code}m${text}\u001b[0m` : text);
  return { red: wrap('1;31'), green: wrap('32'), yellow: wrap('1;33'), dim: wrap('2'), bold: wrap('1') };
}

export function formatReport(report, { colors = false } = {}) {
  const color = palette(colors);
  const from = report.workflow ? `  (${report.workflow}, job ${report.job})` : '';
  const lines = [color.bold(report.command) + color.dim(from), ''];

  if (report.verdict === 'fails_locally') {
    lines.push(
      color.red('This fails on your machine too, so a difference from CI is not the reason.'),
      ...(report.failures.length ? ['  Failing:', ...list(report.failures)] : []),
      ...report.excerpt.map((line) => color.dim(`  | ${line}`)),
      '', '  If it passes in your own folder, something in it could not be copied. Run it there and compare.',
    );
  } else if (report.verdict === 'flaky') {
    lines.push(
      color.yellow(`Flaky: passes ${report.baseline.passed}/${report.baseline.runs} on your machine with nothing changed.`),
      '  Fix that first. Until then a red CI run can be plain chance.',
      ...(report.failures.length ? ['  Failing:', ...list(report.failures)] : []),
      ...report.excerpt.map((line) => color.dim(`  | ${line}`)),
    );
  } else {
    if (report.verdict === 'not_reproduced') {
      lines.push(color.yellow(report.causes.length
        ? 'The CI failure was not reproduced. These other problems showed up.'
        : 'Not reproduced. The tests pass with every difference why-red can test.'), '');
    }
    report.causes.forEach((cause, index) => {
      if (index) lines.push('');
      lines.push(...causeLines(cause, report, color));
    });
    const passed = report.tried.filter((entry) => entry.result === 'passes').map((entry) => NAMES[entry.kind]);
    if (passed.length) lines.push(...(report.causes.length ? [''] : []), `Ruled out: ${passed.join(', ')}`);
    if (report.verdict === 'not_reproduced') {
      lines.push('Not covered: services, network, secrets, CPU and memory limits, system libraries.');
    }
  }
  if (report.notes.length) lines.push('', 'Notes:', ...report.notes.map((note) => `  - ${note}`));
  lines.push('', color.dim(`${report.runs} runs in temporary copies. Your files were not changed.`));
  return lines.join('\n');
}

export function formatSurvey({ ci, groups, notes }) {
  const lines = [`${ci.command}${ci.file ? `  (${ci.file}, job ${ci.job})` : ''}`, ''];
  if (!groups.length) lines.push('No differences found.');
  for (const group of groups) {
    lines.push(`${NAMES[group.kind]}`);
    const atoms = group.alternatives.flat();
    for (const atom of atoms.slice(0, 12)) lines.push(`  ${atom.label}: here ${atom.local}, in CI ${atom.ci}`);
    if (atoms.length > 12) lines.push(`  and ${atoms.length - 12} more`);
  }
  if (notes.length) lines.push('', 'Notes:', ...notes.map((note) => `  - ${note}`));
  return lines.join('\n');
}

/** Plain data without internal fields. */
export function toJson(report) {
  return {
    ...report,
    causes: report.causes.map(({ atoms, ...cause }) => ({ ...cause, reproduce: reproduce({ ...cause, atoms }, report.command) })),
  };
}

export const surveyToJson = ({ ci, groups, notes }) => ({
  command: ci.command, workflow: ci.file, job: ci.job, runsOn: ci.runsOn,
  differences: groups.flatMap((group) => group.alternatives.flat().map(({ id, label, local, ci: remote }) => ({ kind: group.kind, id, label, local, ci: remote }))),
  notes,
});
