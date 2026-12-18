/**
 * Read-only Git baseline snapshot & cross-provider handoff summary for Phase 3.
 * Never mutates Git history, staging area, or working tree.
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

async function runGit(cwd, args, timeoutMs = 8000) {
  try {
    const { stdout } = await execFileAsync('git', args, {
      cwd,
      windowsHide: true,
      timeout: timeoutMs,
      maxBuffer: 1024 * 1024,
    });
    return { ok: true, stdout: String(stdout ?? '') };
  } catch (err) {
    return { ok: false, stdout: '', error: err?.message || String(err) };
  }
}

function parsePorcelainFiles(stdout) {
  const files = new Map(); // path -> statusCode
  for (const line of String(stdout ?? '').split(/\r?\n/u)) {
    if (!line || line.length < 4) continue;
    const status = line.slice(0, 2);
    let filePath = line.slice(3).trim();
    if (filePath.includes(' -> ')) {
      filePath = filePath.split(' -> ').pop().trim();
    }
    if (filePath) files.set(filePath, status);
  }
  return files;
}

export async function captureGitBaseline(workspacePath) {
  if (!workspacePath) return { isGitRepo: false, preExistingFiles: [] };
  const st = await runGit(workspacePath, ['status', '--porcelain']);
  if (!st.ok) {
    return { isGitRepo: false, preExistingFiles: [] };
  }
  const map = parsePorcelainFiles(st.stdout);
  return {
    isGitRepo: true,
    preExistingFiles: [...map.keys()],
    preExistingMap: Object.fromEntries(map.entries()),
  };
}

export async function computeGitChangesSinceBaseline(workspacePath, baseline) {
  if (!baseline?.isGitRepo) {
    return {
      isGitRepo: false,
      preExistingFiles: [],
      newlyChangedFiles: [],
      allChangedFiles: [],
      diffStat: '',
    };
  }
  const [st, diff] = await Promise.all([
    runGit(workspacePath, ['status', '--porcelain']),
    runGit(workspacePath, ['diff', '--stat']),
  ]);
  const current = parsePorcelainFiles(st.stdout);
  const preSet = new Set(baseline.preExistingFiles || []);
  const newlyChangedFiles = [];
  for (const file of current.keys()) {
    if (!preSet.has(file)) newlyChangedFiles.push(file);
  }
  return {
    isGitRepo: true,
    preExistingFiles: [...preSet],
    newlyChangedFiles,
    allChangedFiles: [...current.keys()],
    diffStat: diff.stdout.trim().slice(0, 3000),
  };
}

export function buildHandoffPromptSection(previousAttempts, gitDiffSummary) {
  if (!previousAttempts || previousAttempts.length === 0) return '';
  const lines = ['\n\n--- HANDOFF CONTEXT FROM PREVIOUS ATTEMPT ---'];
  lines.push(
    'An earlier provider attempt stopped before completing the task. Inspect the current workspace state first and continue from existing valid edits without blindly reverting them.',
  );
  for (const att of previousAttempts) {
    lines.push(`- Prior provider: ${att.providerId} (${att.model}) -> ${att.failureKind || att.outcome}`);
  }
  if (gitDiffSummary?.newlyChangedFiles?.length) {
    lines.push(`- Files modified since Phase 3 started: ${gitDiffSummary.newlyChangedFiles.join(', ')}`);
  }
  if (gitDiffSummary?.diffStat) {
    lines.push(`- Current git diff --stat:\n${gitDiffSummary.diffStat}`);
  }
  lines.push('--- END HANDOFF CONTEXT ---\n');
  return lines.join('\n');
}
