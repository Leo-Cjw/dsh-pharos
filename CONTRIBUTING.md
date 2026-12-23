# Contributing to dsh-pharos

## Runtime-Fact Comment Checklist (Issue #37)

Any comment or documentation claim describing DSH host/client runtime behavior (event payloads, dispatch ordering, service contracts, slot schemas, error codes) **must** include:

1. **DSH version** (e.g. `0.2.1-rc.1`, `0.3.0-rc.4`).
2. **Source location** (package/file/function inside `app.asar` or upstream repo path).
3. **Verification method** (asar source read, upstream doc, or live probe/command).

Example:

```js
// 运行时事实（0.2.1-rc.1 dsh-agent-loop，app.asar）：
// 所有 agent/* 事件经 agentEvents() 的 fused() 注入 agent 对象。
```

When upgrading target DSH versions, re-verify entries in `docs/contract-m1.md` §7 against the new `app.asar` or upstream sources before updating code assumptions.

## Development & Verification Checklist

- Keep **zero runtime npm dependencies** (`package.json` has no `dependencies`).
- Edit `lib/settings-view.js` (never hand-edit the inlined `#region settings-view` inside `lib/client.js`), then run:
  ```bash
  node tools/sync-settings-view.mjs
  ```
- When adding or renaming config keys, update all three sources together to preserve key parity (`test/smoke.mjs` enforces this):
  - `lib/host/store.js` (`DEFAULT_CONFIG`, `normalizeConfig`, `applyPutBody`)
  - `lib/client.js` (top-level `DEFAULT_CONFIG`)
  - `lib/settings-view.js` (`defaultConfig`, `writeLocalConfig`)
- When adding or changing UI copy in `lib/settings-view.js`, add both `zh` and `en` entries to `STR` (key parity is enforced by `test/smoke.mjs`).
- Run tests in both UTC and a non-UTC timezone before opening a PR:
  ```bash
  TZ=UTC npm test && TZ=Asia/Shanghai npm test
  ```
