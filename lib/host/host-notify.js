/**
 * dsh-pharos — host half: macOS / Linux 原生通知（hostNotify）。
 *   darwin: osascript，title/body 经 argv 传入（不拼进脚本，无注入面）
 *   linux : notify-send，`--` 之后的内容一律当作位置参数
 * 不经 shell；带超时；失败只返回结果、不抛。
 */

import { spawn } from 'node:child_process';

const URGENT_KINDS = new Set(['error', 'limit', 'watchdog', 'needs-you']);
const clean = (text, max) => String(text ?? '').replaceAll('\0', '').slice(0, max);

export function createHostNotifier({ platform = process.platform, launch = spawn, timeoutMs = 5000, log = () => {} } = {}) {
  const supported = platform === 'darwin' || platform === 'linux';
  const notify = (frame, { sound = false } = {}) => {
    if (!supported) return Promise.resolve({ ok: false, skipped: true, reason: 'unsupported' });
    const title = clean(frame?.sessionTitle ? `DSH Pharos · ${frame.sessionTitle}` : 'DSH Pharos', 256);
    const body = clean(frame?.note || frame?.kind || '通知', 1024);
    let command;
    let args;
    if (platform === 'darwin') {
      command = 'osascript';
      args = ['-e', 'on run argv',
        '-e', sound
          ? 'display notification (item 2 of argv) with title (item 1 of argv) sound name "default"'
          : 'display notification (item 2 of argv) with title (item 1 of argv)',
        '-e', 'end run', '--', title, body];
    } else {
      command = 'notify-send';
      args = ['--app-name=DSH Pharos', `--urgency=${URGENT_KINDS.has(frame?.kind) ? 'critical' : 'normal'}`, '--', title, body];
    }
    return new Promise((resolve) => {
      let settled = false;
      let timer = null;
      let child = null;
      const finish = (result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (!result.ok) log(`host notify failed: ${result.error ?? 'unknown'}`);
        resolve(result);
      };
      try {
        child = launch(command, args, { shell: false, stdio: 'ignore' });
      } catch (error) {
        finish({ ok: false, error: String(error?.message ?? error) });
        return;
      }
      timer = setTimeout(() => {
        try { child.kill(); } catch { /* already gone */ }
        finish({ ok: false, error: 'timeout' });
      }, timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
      child.once('error', (error) => finish({ ok: false, error: String(error?.message ?? error) }));
      child.once('close', (code) => finish(code === 0 ? { ok: true } : { ok: false, error: `exit ${code}` }));
    });
  };
  return { supported, platform, notify };
}
