/**
 * dsh-pharos — host half: 通知收件箱与离开摘要（内存环形缓冲，上限 maxSize）。
 */
import { readFileSync, writeFileSync, renameSync, mkdirSync, unlinkSync } from 'node:fs';
import { mkdir, writeFile, rename, unlink } from 'node:fs/promises';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';

const KIND_LABELS = {
  done: '完成', error: '出错', interrupted: '中断', limit: '上限',
  'needs-you': '需要你', watchdog: '看门狗', job: '后台任务', remote: '远程', workflow: '工作流', test: '测试',
};

const KIND_LABELS_EN = {
  done: 'Done', error: 'Error', interrupted: 'Interrupted', limit: 'Limit',
  'needs-you': 'Needs you', watchdog: 'Watchdog', job: 'Job', remote: 'Remote', workflow: 'Workflow', test: 'Test',
};

export function createInbox({ maxSize = 100, persistPath = null, flushDelayMs = 500, log = () => {}, renameImpl = rename } = {}) {
  const items = []; // oldest → newest
  let dirty = false;
  let disposed = false;
  let writeSeq = 0;
  let inFlight = 0;
  let timer = null;
  let writing = Promise.resolve();

  const isValidEntry = (e) => e !== null && typeof e === 'object' && typeof e.id === 'string'
    && typeof e.kind === 'string' && typeof e.ts === 'number';

  if (persistPath) {
    try {
      const parsed = JSON.parse(readFileSync(persistPath, 'utf8'));
      if (!Array.isArray(parsed)) throw new Error('inbox file is not an array');
      items.push(...parsed.filter(isValidEntry).slice(-maxSize));
    } catch (error) {
      if (error?.code !== 'ENOENT') log(`inbox: failed to load ${persistPath}: ${error?.message ?? error}`);
    }
  }

  const writeSync = () => {
    mkdirSync(dirname(persistPath), { recursive: true });
    const tmp = `${persistPath}.tmp-${process.pid}-${Date.now()}-${randomUUID().slice(0, 8)}`;
    try {
      writeFileSync(tmp, `${JSON.stringify(items)}\n`, { encoding: 'utf8', mode: 0o600 });
      renameSync(tmp, persistPath);
    } catch (error) {
      try { unlinkSync(tmp); } catch { /* tmp may not exist */ }
      throw error;
    }
  };

  const flush = () => {
    if (timer) { clearTimeout(timer); timer = null; }
    if (!persistPath || disposed || !dirty) return writing;
    dirty = false;
    const seq = ++writeSeq;
    const snapshot = JSON.stringify(items);
    inFlight++;
    writing = writing.then(async () => {
      if (disposed || seq !== writeSeq) return;
      const tmp = `${persistPath}.tmp-${process.pid}-${Date.now()}-${randomUUID().slice(0, 8)}`;
      try {
        await mkdir(dirname(persistPath), { recursive: true });
        await writeFile(tmp, `${snapshot}\n`, { encoding: 'utf8', mode: 0o600 });
        if (disposed || seq !== writeSeq) {
          await unlink(tmp).catch(() => {});
          return;
        }
        await renameImpl(tmp, persistPath);
        // 若 dispose() 在 rename 已进入 libuv 后执行，这里立即用最终快照覆盖迟到的旧 rename。
        if (disposed) {
          try { writeSync(); } catch (err) { log(`inbox: failed to persist ${persistPath}: ${err?.message ?? err}`); }
        }
      } catch (error) {
        await unlink(tmp).catch(() => {});
        if (!disposed) dirty = true;
        log(`inbox: failed to persist ${persistPath}: ${error?.message ?? error}`);
      }
    }).finally(() => { inFlight--; });
    return writing;
  };

  const markDirty = () => {
    if (!persistPath) return;
    dirty = true;
    if (timer) return;
    timer = setTimeout(() => { timer = null; void flush(); }, flushDelayMs);
    timer.unref?.();
  };

  const unreadCountOf = () => {
    let n = 0;
    for (const item of items) if (!item.read) n++;
    return n;
  };

  return {
    record(frame, { suppressedReason = '' } = {}) {
      if (!frame || typeof frame !== 'object') return null;
      if (frame.kind === 'agents' || frame.silent === true) return null;
      const entry = {
        id: String(frame.id ?? ''),
        kind: String(frame.kind ?? ''),
        severity: String(frame.severity ?? 'info'),
        sessionId: String(frame.sessionId ?? ''),
        sessionTitle: String(frame.sessionTitle ?? ''),
        note: typeof frame.note === 'string' ? frame.note.slice(0, 500) : '',
        ts: typeof frame.ts === 'number' ? frame.ts : Date.now(),
        ...(typeof frame.cwd === 'string' && frame.cwd !== '' ? { cwd: frame.cwd } : {}),
        ...(typeof frame.branch === 'string' && frame.branch !== '' ? { branch: frame.branch } : {}),
        suppressedReason: typeof suppressedReason === 'string' ? suppressedReason : '',
        read: false,
      };
      items.push(entry);
      while (items.length > maxSize) items.shift();
      markDirty();
      return entry;
    },

    list({ unreadOnly = false, limit = 50, offset = 0, kind = '', q = '' } = {}) {
      const needle = typeof q === 'string' ? q.trim().toLowerCase() : '';
      const filtered = items.filter((it) => {
        if (unreadOnly && it.read) return false;
        if (typeof kind === 'string' && kind !== '' && it.kind !== kind) return false;
        if (needle !== '' && !`${it.sessionTitle}\n${it.note}`.toLowerCase().includes(needle)) return false;
        return true;
      });
      const total = filtered.length;
      const cap = typeof limit === 'number' && Number.isFinite(limit) && limit > 0 ? Math.min(Math.floor(limit), maxSize) : 50;
      const off = typeof offset === 'number' && Number.isFinite(offset) && offset >= 0 ? Math.floor(offset) : 0;
      const page = [...filtered].reverse().slice(off, off + cap);
      return {
        items: page,
        total,
        limit: cap,
        offset: off,
        hasMore: off + page.length < total,
        maxSize,
        unreadCount: unreadCountOf(),
      };
    },

    markRead(ids = 'all') {
      if (ids === 'all' || ids === undefined || ids === null) {
        for (const item of items) item.read = true;
      } else if (Array.isArray(ids)) {
        const set = new Set(ids.filter((id) => typeof id === 'string' && id !== ''));
        for (const item of items) if (set.has(item.id)) item.read = true;
      }
      markDirty();
      return { unreadCount: unreadCountOf() };
    },

    clear() {
      items.length = 0;
      markDirty();
      return { unreadCount: 0 };
    },

    flush,

    sessionIdsFor(ids) {
      if (!Array.isArray(ids) || ids.length === 0) return [];
      const wanted = new Set(ids.filter((id) => typeof id === 'string' && id !== ''));
      const sids = new Set();
      for (const item of items) {
        if (wanted.has(item.id) && typeof item.sessionId === 'string' && item.sessionId !== '') {
          sids.add(item.sessionId);
        }
      }
      return [...sids];
    },

    dispose() {
      disposed = true;
      writeSeq++;
      if (timer) { clearTimeout(timer); timer = null; }
      if (persistPath && (dirty || inFlight > 0)) {
        dirty = false;
        try { writeSync(); } catch (error) { log(`inbox: failed to persist ${persistPath}: ${error?.message ?? error}`); }
      }
    },

    buildDigest({ sinceTs = 0, unreadOnly = true, suppressedReason, language = 'zh' } = {}) {
      const reasons = suppressedReason instanceof Set ? suppressedReason
        : Array.isArray(suppressedReason) ? new Set(suppressedReason)
          : typeof suppressedReason === 'string' && suppressedReason !== '' ? new Set([suppressedReason]) : null;
      const matched = items.filter((item) => {
        if (item.ts < sinceTs) return false;
        if (unreadOnly && item.read) return false;
        if (reasons !== null && !reasons.has(item.suppressedReason)) return false;
        return true;
      });
      if (matched.length === 0) return { count: 0, summary: '', items: [] };
      const isEn = language === 'en';
      const labels = isEn ? KIND_LABELS_EN : KIND_LABELS;
      const counts = new Map();
      for (const item of matched) counts.set(item.kind, (counts.get(item.kind) ?? 0) + 1);
      const breakdown = [...counts.entries()]
        .map(([k, n]) => `${labels[k] || k} ${n}`)
        .join(isEn ? ', ' : '、');
      const previews = matched.slice(-5).reverse()
        .map((it) => (isEn
          ? `· ${it.sessionTitle || it.kind}: ${it.note || labels[it.kind] || it.kind}`
          : `· ${it.sessionTitle || it.kind}：${it.note || labels[it.kind] || it.kind}`));
      const summary = isEn
        ? `${matched.length} notification${matched.length === 1 ? '' : 's'} while away (${breakdown})\n${previews.join('\n')}`
        : `离开期间共 ${matched.length} 条通知（${breakdown}）\n${previews.join('\n')}`;
      return { count: matched.length, summary, items: matched };
    },
  };
}
