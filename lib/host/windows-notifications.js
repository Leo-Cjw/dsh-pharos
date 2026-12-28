import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { randomBytes, createHash } from 'node:crypto';
import { win32 } from 'node:path';
import { createInterface } from 'node:readline';
import { ensureWindowsNotificationActivation } from './notification-activation.js';

const ACTIVATION_SOURCE = readFileSync(new URL('./notification-activation.cs', import.meta.url), 'utf8');
const SCRIPT = "$activationHash='" + createHash('sha256').update(ACTIVATION_SOURCE).digest('hex') + "';\n"
  + readFileSync(new URL('./windows-notifications.ps1', import.meta.url), 'utf8');
const KINDS = new Set([
  'done', 'attention', 'error', 'interrupted', 'limit', 'job', 'remote', 'test', 'workflow', 'watchdog',
]);
const XML10_INVALID_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const stripXmlInvalidChars = (value) => String(value ?? '').replace(XML10_INVALID_RE, '');

export function validNativeNotification(body) {
  return body && typeof body === 'object' && !Array.isArray(body)
    && typeof body.clientId === 'string'
    && /^pharos-wf-[a-z0-9]+-[a-z0-9]+$/.test(body.clientId)
    && body.clientId.length <= 48
    && typeof body.key === 'string'
    && body.key.startsWith(body.clientId + '-')
    && /^[a-z0-9-]+$/.test(body.key)
    && body.key.length <= 60
    && KINDS.has(body.kind)
    && typeof body.sessionId === 'string'
    && body.sessionId.length > 0
    && body.sessionId.length <= 512
    && typeof body.title === 'string'
    && body.title.length > 0
    && body.title.length <= 256
    && typeof body.body === 'string'
    && body.body.length <= 8192
    && typeof body.autoFocus === 'boolean';
}

/** One lazily started native helper per host. A native timeout never releases its activation callback. */
export function createWindowsNotificationBroker({
  platform = process.platform,
  launch = spawn,
  systemRoot = process.env.SystemRoot ?? 'C:\\Windows',
  timeoutMs = 15000,
  onEvent = () => {},
  activationPort,
  ensureActivation = ensureWindowsNotificationActivation,
} = {}) {
  let child = null;
  let reader = null;
  let disposed = false;
  const pending = new Map();
  const entries = new Map();
  const events = [];
  const tickets = new Map();
  let activationReady = false;
  const supported = platform === 'win32'
    && Number.isInteger(activationPort)
    && activationPort > 0
    && activationPort <= 65535;
  let chain = Promise.resolve();

  const failAll = () => {
    for (const entry of entries.values()) {
      try { onEvent({ event: 'failed', ...entry }); } catch { /* contained */ }
    }
    for (const pendingItem of pending.values()) {
      clearTimeout(pendingItem.timer);
      pendingItem.reject(new Error('native notification helper stopped'));
    }
    pending.clear();
    entries.clear();
    tickets.clear();
    reader?.close();
    reader = null;
    const oldChild = child;
    child = null;
    try { oldChild?.kill(); } catch { /* already exited */ }
  };

  const start = () => {
    if (child) return;
    if (disposed || !supported) throw new Error('native notifications unavailable');
    child = launch(
      win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(SCRIPT, 'utf16le').toString('base64')],
      { shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] },
    );
    const owner = child;
    const failed = () => {
      if (child === owner) failAll();
    };
    child.once('error', failed);
    child.once('close', failed);
    child.stdin.on('error', failed);
    reader = createInterface({ input: child.stdout });
    reader.on('line', (line) => {
      let event;
      try {
        event = JSON.parse(line);
      } catch {
        return;
      }
      events.push({
        event: event.event,
        id: event.id,
        op: event.op,
        reason: event.reason,
        desktopPid: event.desktopPid,
        ts: Date.now(),
      });
      while (events.length > 20) events.shift();
      if (event.event === 'ack') {
        const key = `${event.op}:${event.id}`;
        const pendingItem = pending.get(key);
        if (!pendingItem) return;
        clearTimeout(pendingItem.timer);
        pending.delete(key);
        if (event.ok === true) {
          pendingItem.resolve();
        } else {
          pendingItem.reject(new Error('native notification command failed'));
        }
      } else if (event.event === 'activated' || event.event === 'failed' || event.event === 'closed') {
        const entry = entries.get(event.id);
        if (!entry || entry.retired) return;
        entries.delete(event.id);
        tickets.delete(entry.ticket);
        try { onEvent({ event: event.event, ...entry }); } catch { /* contained */ }
        enqueue(() => command({ op: 'remove', id: event.id })).catch(() => {});
      }
    });
    // Fixed bundled source travels over stdin to stay below Windows' command-line limit.
    child.stdin.write(`${JSON.stringify({ source: ACTIVATION_SOURCE, desktopPid: process.ppid })}\n`);
  };

  const command = (payload) => new Promise((resolve, reject) => {
    start();
    const key = `${payload.op}:${payload.id}`;
    const timer = setTimeout(() => {
      failAll();
      reject(new Error('native notification command timed out'));
    }, timeoutMs);
    pending.set(key, { resolve, reject, timer });
    try {
      child.stdin.write(`${JSON.stringify(payload)}\n`);
    } catch {
      failAll();
    }
  });

  const enqueue = (fn) => {
    const work = chain.then(fn);
    chain = work.catch(() => {});
    return work;
  };

  const retire = async (id) => {
    const entry = entries.get(id);
    if (entry) {
      entry.retired = true;
      tickets.delete(entry.ticket);
    }
    await command({ op: 'remove', id });
    entries.delete(id);
  };

  return {
    supported,
    show(body) {
      if (!validNativeNotification(body)) return Promise.reject(new Error('invalid native notification'));
      return enqueue(async () => {
        if (disposed) throw new Error('native notifications disposed');
        if (!supported) throw new Error('native notifications unavailable');
        if (!activationReady) {
          await ensureActivation({ launch, systemRoot });
          activationReady = true;
        }
        if (disposed) throw new Error('native notifications disposed');
        if ([...entries.values()].some((e) => e.clientId === body.clientId && e.key === body.key)) {
          throw new Error('duplicate native notification');
        }
        if (body.kind === 'workflow') {
          const workflowEntries = [...entries].filter(([, e]) => e.clientId === body.clientId && e.kind === 'workflow');
          while (workflowEntries.length >= 3) await retire(workflowEntries.shift()[0]);
        }
        if (entries.size >= 512) throw new Error('native notification capacity reached');
        const id = `pharos-native-${randomBytes(12).toString('hex')}`;
        const ticket = randomBytes(24).toString('hex');
        tickets.set(ticket, id);
        // Request fields must never override native event names, IDs or retirement state.
        entries.set(id, {
          clientId: body.clientId,
          key: body.key,
          kind: body.kind,
          sessionId: body.sessionId,
          autoFocus: body.autoFocus,
          id,
          ticket,
        });
        try {
          const safeTitle = stripXmlInvalidChars(body.title) || 'DSH Pharos';
          const safeBody = stripXmlInvalidChars(body.body);
          await command({ op: 'show', id, title: safeTitle, body: safeBody, activation: `${activationPort}/${ticket}` });
        } catch (error) {
          entries.delete(id);
          tickets.delete(ticket);
          throw error;
        }
        return { id, requested: true };
      });
    },
    release(clientId) {
      return enqueue(async () => {
        for (const [id, entry] of [...entries]) {
          if (entry.clientId === clientId) await retire(id);
        }
      });
    },
    peek(ticket) {
      const entry = entries.get(tickets.get(ticket));
      return entry && !entry.retired ? entry : false;
    },
    activate(ticket, { foregroundGranted = false } = {}) {
      const id = tickets.get(ticket);
      const entry = entries.get(id);
      if (!entry || entry.retired) return false;
      entries.delete(id);
      tickets.delete(ticket);
      events.push({
        event: 'com-activated',
        id,
        foregroundGranted: foregroundGranted === true,
        ts: Date.now(),
      });
      while (events.length > 20) events.shift();
      enqueue(() => command({ op: 'remove', id })).catch(() => {});
      return entry;
    },
    dispose() {
      disposed = true;
      const owner = child;
      if (owner) {
        try { owner.stdin.end(); } catch { /* already closed */ }
        setTimeout(() => {
          if (child === owner) failAll();
        }, 2000).unref();
      } else {
        failAll();
      }
    },
    size: () => entries.size,
    debug: () => ({
      pid: child?.pid ?? null,
      pending: pending.size,
      entries: entries.size,
      events: [...events],
    }),
  };
}
