/**
 * dsh-pharos — host half: 通知收件箱与离开摘要（内存环形缓冲，上限 maxSize）。
 */

const KIND_LABELS = {
  done: '完成', error: '出错', interrupted: '中断', limit: '上限',
  'needs-you': '需要你', watchdog: '看门狗', job: '后台任务', remote: '远程', workflow: '工作流', test: '测试',
};

const KIND_LABELS_EN = {
  done: 'Done', error: 'Error', interrupted: 'Interrupted', limit: 'Limit',
  'needs-you': 'Needs you', watchdog: 'Watchdog', job: 'Job', remote: 'Remote', workflow: 'Workflow', test: 'Test',
};

export function createInbox({ maxSize = 100 } = {}) {
  const items = []; // oldest → newest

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
      return entry;
    },

    list({ unreadOnly = false, limit = 50, offset = 0 } = {}) {
      const filtered = unreadOnly ? items.filter((it) => !it.read) : items;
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
      return { unreadCount: unreadCountOf() };
    },

    clear() {
      items.length = 0;
      return { unreadCount: 0 };
    },

    buildDigest({ sinceTs = 0, unreadOnly = true, suppressedReason, language = 'zh' } = {}) {
      const matched = items.filter((item) => {
        if (item.ts < sinceTs) return false;
        if (unreadOnly && item.read) return false;
        if (typeof suppressedReason === 'string' && suppressedReason !== '' && item.suppressedReason !== suppressedReason) {
          return false;
        }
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
