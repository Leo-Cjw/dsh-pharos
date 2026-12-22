// dsh-pharos — 把规范源 lib/settings-view.js 内联进浏览器 bundle lib/client.js。
//
// 背景：浏览器半是单文件 bundle（__ModuleLoader__ 只服务一块 entry），
// 运行时无法按文件加载 lib/settings-view.js，因此视图以内联形式存在于
// lib/client.js 的 //#region settings-view … //#endregion settings-view 块
// （契约 §1 文件职责）。本脚本保持「独立文件为规范源」：视图改动只改
// settings-view.js，然后运行本脚本重新生成内联区（pretest 会自动执行）。
//
// 幂等：按 region 边界整体替换，重复运行输出一致（第二次跑不会再报错）。
//
// 用法：node tools/sync-settings-view.mjs   （幂等；输出已同步提示）

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REGION_START = '//#region settings-view';
const REGION_END = '//#endregion settings-view';

/**
 * 纯函数：把 settings-view.js 的 IIFE 主体内联进 client.js 的 region 块。
 * 供 CLI 与 test/smoke.mjs 同步不变式守护共用（#21）。
 */
export function renderClientWithSettingsView(viewSrc, clientSrc) {
  // 按「行」定位 region 边界：trim 后精确等于标记的行。缩进无关、
  // 也不怕文件头注释里的字面串（trim 后不相等，不会误匹配）。
  const lines = clientSrc.split('\n');
  let regionStartLine = -1;
  let regionEndLine = -1;
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (trimmed === REGION_START) { regionStartLine = i; break; }
  }
  if (regionStartLine >= 0) {
    for (let i = regionStartLine + 1; i < lines.length; i++) {
      if (lines[i].trim() === REGION_END) { regionEndLine = i; break; }
    }
  }
  if (regionStartLine < 0 || regionEndLine < 0) {
    throw new Error(`client.js 缺少 region 边界（${REGION_START} / ${REGION_END}，可能已被改写？）`);
  }

  // 提取 settings-view 的 IIFE 主体：`(function (globalScope) {` 之后到
  // `// [settings-view:tail]` 之前（尾部的 module.exports 追加段不内联）。
  const open = viewSrc.indexOf('(function (globalScope) {');
  const tail = viewSrc.indexOf('// [settings-view:tail]', open);
  if (open < 0 || tail < 0 || tail <= open) {
    throw new Error('无法定位 settings-view 的 IIFE 边界（文件结构变化？）');
  }
  let body = viewSrc.slice(open, tail);
  body = body.replace(/\s*$/, '\n');
  body = body.replace(/^\(function \(globalScope\) \{/, '');

  const inline =
    '\t// 规范源：lib/settings-view.js —— 修改视图请改独立文件，然后运行\n' +
    '\t// `node tools/sync-settings-view.mjs` 重新生成本 region（保证同步；pretest 自动执行）。\n' +
    '\tvar pharosSettingsView = (function (globalScope) { // eslint-disable-line no-unused-vars\n' +
    body +
    '\treturn { mountSettingsSection: mountSettingsSection, version: PKG_VERSION };\n' +
    '\t})(typeof window !== "undefined" ? window : (typeof globalThis !== "undefined" ? globalThis : this));\n';

  const head = lines.slice(0, regionStartLine).join('\n');
  const tailLines = lines.slice(regionEndLine + 1);
  return head + '\n' + REGION_START + '\n' + inline + '\t' + REGION_END +
    (tailLines.length > 0 ? '\n' + tailLines.join('\n') : '');
}

const isCli = Boolean(process.argv[1]) && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (isCli) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const viewFile = path.join(root, 'lib', 'settings-view.js');
  const clientFile = path.join(root, 'lib', 'client.js');
  const view = fs.readFileSync(viewFile, 'utf8');
  const client = fs.readFileSync(clientFile, 'utf8');
  const next = renderClientWithSettingsView(view, client);
  fs.writeFileSync(clientFile, next);
  const inlineLines = next.slice(next.indexOf(REGION_START), next.indexOf(REGION_END)).match(/\n/g)?.length ?? 0;
  console.log(`[sync-settings-view] 已内联 ${Math.max(0, inlineLines - 1)} 行视图代码 → ${clientFile}`);
}
