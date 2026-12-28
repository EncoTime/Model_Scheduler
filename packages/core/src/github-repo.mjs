/**
 * Shared strict GitHub `owner/repo` parser returning canonical string or `''`.
 * Adapters needing `null` on invalid input wrap via `parseGithubRepo(raw) || null`.
 */

const GITHUB_REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u;

export function parseGithubRepo(input) {
  let raw = String(input ?? '').trim();
  if (!raw) return '';
  raw = raw
    .replace(/^https?:\/\/github\.com\//iu, '')
    .replace(/^git@github\.com:/iu, '')
    .replace(/^\/+|\/+$/gu, '')
    .replace(/\.git$/iu, '')
    .replace(/\/+$/u, '');
  if (!GITHUB_REPO_RE.test(raw)) return '';
  const [owner, repo] = raw.split('/');
  if (!owner || !repo || owner === '.' || owner === '..' || repo === '.' || repo === '..') {
    return '';
  }
  return `${owner}/${repo}`;
}
