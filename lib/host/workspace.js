/**
 * dsh-pharos — host half: 会话工作区（cwd）与 git 分支解析。
 * 分支直接读 .git/HEAD（支持 worktree 的 `.git` 文件），不起子进程；失败一律返回 ''。
 */

import { readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve, isAbsolute } from 'node:path';

const BRANCH_CACHE_MAX = 128;
const branchCache = new Map(); // cwd → { branch, ts }

export function clearBranchCache() {
  branchCache.clear();
}

/** 会话工作目录：header.cwd → session.cwd → session.workspace.cwd。 */
export function sessionCwdOf(session) {
  if (!session || typeof session !== 'object') return '';
  for (const value of [session.header?.cwd, session.cwd, session.workspace?.cwd]) {
    if (typeof value === 'string' && value !== '') return value;
  }
  return '';
}

/** cwd 末段目录名（兼容 / 与 \）。 */
export function workspaceNameOf(cwd) {
  if (typeof cwd !== 'string' || cwd === '') return '';
  const parts = cwd.split(/[\\/]+/).filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : '';
}

function branchFromHead(headFile) {
  const head = readFileSync(headFile, 'utf8').trim();
  if (head.startsWith('ref: refs/heads/')) return head.slice('ref: refs/heads/'.length).trim();
  if (/^[0-9a-f]{40}$/i.test(head)) return head.slice(0, 7);
  return '';
}

function readBranch(cwd) {
  let dir = resolve(cwd);
  for (let i = 0; i < 16; i++) {
    const dotGit = join(dir, '.git');
    let stat = null;
    try { stat = statSync(dotGit); } catch { /* 无 .git，继续向上 */ }
    if (stat) {
      if (stat.isDirectory()) return branchFromHead(join(dotGit, 'HEAD'));
      const pointer = readFileSync(dotGit, 'utf8').trim();
      const match = /^gitdir:\s*(.+)$/m.exec(pointer);
      if (!match) return '';
      const gitdir = isAbsolute(match[1].trim()) ? match[1].trim() : resolve(dir, match[1].trim());
      return branchFromHead(join(gitdir, 'HEAD'));
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return '';
}

export function resolveGitBranch(cwd, { ttlMs = 5000, now = () => Date.now() } = {}) {
  if (typeof cwd !== 'string' || cwd === '') return '';
  const t = now();
  const hit = branchCache.get(cwd);
  if (hit && t - hit.ts < ttlMs) return hit.branch;
  let branch = '';
  try { branch = readBranch(cwd); } catch { branch = ''; }
  branchCache.set(cwd, { branch, ts: t });
  while (branchCache.size > BRANCH_CACHE_MAX) branchCache.delete(branchCache.keys().next().value);
  return branch;
}
