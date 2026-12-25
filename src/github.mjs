import { capture } from './proc.mjs';
import { UsageError } from './repo.mjs';

const RUN_URL = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/actions\/runs\/(\d+)(?:\/(?:attempts\/\d+\/)?job\/(\d+))?/;

const findToken = () =>
  process.env.GITHUB_TOKEN || process.env.GH_TOKEN || capture('gh', ['auth', 'token'])?.trim() || null;

/** The failed job behind a GitHub Actions run URL: which one, at which commit, and its log. */
export async function fetchRun(url) {
  const match = RUN_URL.exec(url);
  if (!match) throw new UsageError(`Not a GitHub Actions run URL: ${url}`);
  const [, owner, repo, runId, jobId] = match;
  const token = findToken();
  const api = async (route, as = 'json') => {
    const response = await fetch(`https://api.github.com/repos/${owner}/${repo}/actions/${route}`, {
      headers: {
        accept: 'application/vnd.github+json',
        'user-agent': 'why-red',
        ...(token && { authorization: `Bearer ${token}` }),
      },
      signal: AbortSignal.timeout(60_000),
    });
    if (!response.ok) {
      const hint = !token && [401, 403, 404].includes(response.status) ? ' Set GITHUB_TOKEN or run "gh auth login".' : '';
      throw new UsageError(`GitHub answered ${response.status} for ${route}.${hint}`);
    }
    return response[as]();
  };

  const [run, { jobs }] = await Promise.all([api(`runs/${runId}`), api(`runs/${runId}/jobs?per_page=100`)]);
  const job = jobId ? jobs.find((entry) => String(entry.id) === jobId) : jobs.find((entry) => entry.conclusion === 'failure');
  if (!job) throw new UsageError('That run has no failed job.');
  const notes = [];
  let log = '';
  if (token) log = await api(`jobs/${job.id}/logs`, 'text');
  else notes.push('GitHub only gives logs to signed-in users. Set GITHUB_TOKEN or run "gh auth login" to match failures against CI.');
  return {
    log,
    notes,
    sha: run.head_sha,
    workflow: String(run.path ?? '').split('@')[0].split('/').at(-1),
    jobName: job.name,
    stepName: job.steps?.find((step) => step.conclusion === 'failure')?.name ?? null,
  };
}
