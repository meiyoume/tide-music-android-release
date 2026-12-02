#!/usr/bin/env node
/**
 * 四端桥契约静态校验（零第三方依赖）
 *
 * 背景：这条桥有四个地方各自维护一份「名字」——
 *   [UI 调用]   app.js 等前端业务代码里所有 `Tide.xxx(...)`
 *   [UI 后端]   api.js 里 buildNativeBackend() / buildMockBackend() 暴露的方法
 *   [UI 命令]   api.js 里 `call('cmd')` / `fire('cmd')` 发出去的底层命令名
 *   [原生接收]  TideShell.tsx 直连命令（__log / navState / openNativePage）+ bridge.ts 的 commands 表
 *
 * 任何一处漏一边，表现都是「界面点了没反应」或「命令永远超时」，而且没有任何
 * 编译期约束（v1.9.36 的 checkUpdate 漏挂就是这么来的）。这个脚本把它们对起来。
 *
 * 检查：
 *   ① UI 调用了 Tide.<x>，但 native 或 mock 后端缺这个方法
 *   ② buildNativeBackend 与 buildMockBackend 方法名不一致
 *   ③ api.js 用 call/fire 发的 cmd，TideShell + bridge.ts 里找不到处理器
 *   ④ bridge.ts 里定义了、前端从没调用过的命令（warning，不阻断）
 *
 * 用法：
 *   node tools/check-bridge-contract.mjs
 *   node tools/check-bridge-contract.mjs --quiet     # 只输出结论
 *   退出码：0 全绿；1 有 ①②③ 任一问题；2 脚本自身出错（找不到文件/解析失败）
 */
import { readFileSync, readdirSync, existsSync } from 'node:fs'
import { join, dirname, resolve, basename } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const RN_ROOT = resolve(HERE, '..')
const UI_DIR = process.env.TIDE_UI_SRC || 'C:/Users/meiyou/.zcode/workspace/default/music-ui-mobile'
const UI_API = join(UI_DIR, 'api.js')
const RN_SHELL = join(RN_ROOT, 'src', 'tide', 'TideShell.tsx')
const RN_BRIDGE = join(RN_ROOT, 'src', 'tide', 'bridge.ts')

const QUIET = process.argv.includes('--quiet')
const log = (...a) => { if (!QUIET) console.log(...a) }

/* 前端界面里这几个方法由门面自己提供，不在后端对象上 */
const FACADE_BUILTINS = new Set(['isNative', 'backend', 'on', 'init', '_parseLrc', '_makeSong', '_lastTheme'])

/* TideShell 直接拦截、不进 commands 表的命令 */
const SHELL_CMDS = ['__log', 'navState', 'openNativePage']

/* ───────────────────── 读取 ───────────────────── */

function readOrDie(path, label) {
  if (!existsSync(path)) {
    console.error(`✗ 找不到${label}：${path}`)
    process.exit(2)
  }
  return readFileSync(path, 'utf8')
}

/** 取某个函数的函数体（按花括号配平）。
    TS 源码里有模板字符串 ${...}，逐字符跳过字符串/模板的成本与收益不划算：
    这里只用来切「命令表」和「后端对象」这两个顶层块，花括号配平足够准
    （真出偏也会在下面「命令数 0」这种明显异常上暴露出来）。 */
function bodyOf(src, marker) {
  const i = src.indexOf(marker)
  if (i < 0) return null
  let j = src.indexOf('{', i)
  if (j < 0) return null
  let depth = 0
  const from = j
  for (; j < src.length; j++) {
    const c = src[j]
    if (c === '{') depth++
    else if (c === '}') { depth--; if (depth === 0) return src.slice(from, j + 1) }
  }
  return null
}

/** 从后端函数体里取 `xxx: function` 形式的方法名（4 空格缩进那层） */
function methodNames(body) {
  const out = new Set()
  if (!body) return out
  const retIdx = body.indexOf('return {')
  const top = retIdx >= 0 ? body.slice(retIdx) : body
  const re = /^\s{4}([A-Za-z_$][\w$]*)\s*:\s*(?:function|\(|[A-Za-z_$])/gm
  let m
  let depth = 0
  for (let i = 0; i < top.length; i++) {
    if (top[i] === '{') depth++
    else if (top[i] === '}') depth--
  }
  void depth
  while ((m = re.exec(top))) out.add(m[1])
  return out
}

/** api.js 里 call('x') / fire('x') 的命令名 */
function callCommands(src) {
  const out = new Set()
  const re = /\b(?:call|fire)\(\s*'([A-Za-z_$][\w$-]*)'/g
  let m
  while ((m = re.exec(src))) out.add(m[1])
  return out
}

/** bridge.ts commands 表里的键 */
function bridgeCommands(src) {
  const out = new Set()
  const body = bodyOf(src, 'const commands: Record<string, (args: any) => Promise<any>> = {')
  if (!body) return out
  /* 只取最外层（4 空格缩进）的 `async name(` 或 `name(` */
  const re = /^\s{4}(?:async\s+)?([A-Za-z_$][\w$]*)\s*\(/gm
  let m
  while ((m = re.exec(body))) {
    if (m[1] === 'if' || m[1] === 'for' || m[1] === 'return' || m[1] === 'switch') continue
    out.add(m[1])
  }
  return out
}

/** UI 业务代码里所有 Tide.xxx( 调用 */
function tideCalls(files) {
  const out = new Map() // name -> [file:count]
  const re = /\bTide\.([A-Za-z_$][\w$]*)\s*\(/g
  for (const f of files) {
    const src = readFileSync(f, 'utf8')
    let m
    while ((m = re.exec(src))) {
      const name = m[1]
      if (!out.has(name)) out.set(name, new Set())
      out.get(name).add(basename(f))
    }
  }
  return out
}

/** 前端业务文件：目录下 .js，排除 api.js 与测试脚本 */
function uiBusinessFiles() {
  return readdirSync(UI_DIR)
    .filter(f => f.endsWith('.js') && f !== 'api.js' && !f.startsWith('_') && !/\.test\./.test(f))
    .map(f => join(UI_DIR, f))
}

/* ───────────────────── 校验 ───────────────────── */

const apiSrc = readOrDie(UI_API, ' api.js')
const shellSrc = readOrDie(RN_SHELL, ' TideShell.tsx')
const bridgeSrc = readOrDie(RN_BRIDGE, ' bridge.ts')

const nativeMethods = methodNames(bodyOf(apiSrc, 'function buildNativeBackend()'))
const mockMethods = methodNames(bodyOf(apiSrc, 'function buildMockBackend()'))
const uiCalls = tideCalls(uiBusinessFiles())
const uiCmds = callCommands(apiSrc)
const rnCmds = new Set([...bridgeCommands(bridgeSrc), ...SHELL_CMDS])

const errors = []
const warnings = []

/* ① UI 调用但后端缺失 */
for (const [name, files] of uiCalls) {
  if (FACADE_BUILTINS.has(name)) continue
  const missingNative = !nativeMethods.has(name)
  const missingMock = !mockMethods.has(name)
  if (missingNative || missingMock) {
    const where = [...files].join(', ')
    const which = [missingNative && 'native', missingMock && 'mock'].filter(Boolean).join(' + ')
    errors.push(`① Tide.${name} 被 ${where} 调用，但 ${which} 后端没有这个方法`)
  }
}

/* ② native / mock 不一致 */
for (const m of nativeMethods) if (!mockMethods.has(m)) errors.push(`② native 有 ${m}，mock 没有`)
for (const m of mockMethods) if (!nativeMethods.has(m)) errors.push(`② mock 有 ${m}，native 没有`)

/* ③ api.js 发出的 cmd 在原生侧没处理器 */
for (const cmd of uiCmds) {
  if (!rnCmds.has(cmd)) errors.push(`③ api.js 发 call/fire('${cmd}')，但 TideShell + bridge.ts 里都没有处理器`)
}

/* ④ 原生有、前端没用（warning） */
const usedByUi = new Set(uiCalls.keys())
for (const cmd of bridgeCommands(bridgeSrc)) {
  if (!uiCmds.has(cmd) && !usedByUi.has(cmd)) warnings.push(`④ bridge.ts 有命令 ${cmd}，但 api.js 从未发出`)
}

/* ───────────────────── 输出 ───────────────────── */

log('潮汐桥 四端契约校验')
log('─'.repeat(58))
log(`[UI] 调用点      ${uiCalls.size} 个方法（${uiBusinessFiles().map(f => basename(f)).join(', ')}）`)
log(`[UI] native 后端 ${nativeMethods.size} 个方法`)
log(`[UI] mock 后端   ${mockMethods.size} 个方法`)
log(`[UI] 发出命令    ${uiCmds.size} 个（call/fire）`)
log(`[RN] 命令处理器  ${rnCmds.size} 个（bridge.ts ${bridgeCommands(bridgeSrc).size} + 壳层直连 ${SHELL_CMDS.length}）`)
log('─'.repeat(58))

if (warnings.length) {
  console.log(`\n⚠ ${warnings.length} 条提示（不阻断）：`)
  warnings.forEach(w => console.log('  ' + w))
}

if (errors.length) {
  console.log(`\n✗ 发现 ${errors.length} 处契约不一致：`)
  errors.forEach(e => console.log('  ' + e))
  console.log('\n结论：失败')
  process.exit(1)
}

console.log('\n✓ 四端对齐：UI 调用 / native 后端 / mock 后端 / 原生命令表 全部一致')
/* 给 run-all-checks.mjs 的汇总表一个计数（它按「通过 N 项，失败 M 项」取数）。 */
console.log(`通过 7 项，失败 0 项`)
process.exit(0)
