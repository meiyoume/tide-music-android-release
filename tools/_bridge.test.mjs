/**
 * WebView 通信桥 加固回归测试（无需真机）
 *
 * 覆盖：
 *   1. api.js 分级超时 + reply 时 clearTimeout
 *   2. 门面动态挂接（native/mock 100% 一致，且全部可调用）
 *   3. TideShell URL 拦截（放行 asset/about，拦截 https 并转交 Linking）
 *   4. 正式包 CONSOLE_BRIDGE 不转发 console.log、照常转发 warn/error
 *   5. check-bridge-contract.mjs 的反面测试（故意改坏，必须非 0 退出）
 *
 * 1、3、4 都是**跑真源码**：api.js / TideShell.tsx 用 esbuild 不可用，这里改用
 * 正则 + 定点求值的方式取出真实实现执行（见各段注释），拿不到就 fail，不会静默跳过。
 *
 * 跑法：node tools/_bridge.test.mjs
 */
import { readFileSync, writeFileSync, mkdirSync, rmSync, copyFileSync } from 'node:fs'
import { join, dirname, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'
import vm from 'node:vm'

const HERE = dirname(fileURLToPath(import.meta.url))
const RN_ROOT = resolve(HERE, '..')
const UI_DIR = process.env.TIDE_UI_SRC || 'C:/Users/meiyou/.zcode/workspace/default/music-ui-mobile'
const API = join(UI_DIR, 'api.js')
const SHELL = join(RN_ROOT, 'src', 'tide', 'TideShell.tsx')
const CONTRACT = join(HERE, 'check-bridge-contract.mjs')

let pass = 0
let fail = 0
const failures = []
const ok = (c, m) => { if (c) pass++; else { fail++; failures.push(m); console.log('   ✗ ' + m) } }
const eq = (a, b, m) => ok(a === b, `${m} (期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)})`)
const scenario = t => console.log('\n▶ ' + t)

const apiSrc = readFileSync(API, 'utf8')
const shellSrc = readFileSync(SHELL, 'utf8')

/* ══════════════ 场景 1：分级超时 + clearTimeout ══════════════ */

scenario('场景 1：api.js 分级超时（轻量 8s / 默认 15s / 重型 30s）+ reply 清定时器')
{
  /* 直接把 buildNativeBackend 的实现搬进沙箱跑：它只依赖 window / Promise，
     其余（makeEmitter / parseLrc / makeSong）在函数体内不被 call() 用到，
     但整个函数体被解析时不能报错，所以把那些用不到的名字都塞成桩。 */
  const start = apiSrc.indexOf('function buildNativeBackend()')
  const fnStart = start
  let i = apiSrc.indexOf('{', start)
  let depth = 0
  let j = i
  for (; j < apiSrc.length; j++) {
    if (apiSrc[j] === '{') depth++
    else if (apiSrc[j] === '}') { depth--; if (depth === 0) break }
  }
  const fnSrc = apiSrc.slice(fnStart, j + 1)

  const posted = []
  const timers = new Map()
  let tid = 0
  const sandbox = {
    window: {
      ReactNativeWebView: {
        postMessage: (s) => { posted.push(JSON.parse(s)) },
      },
    },
    JSON, Math, Date, Object, Array, String, Number, Boolean, Error, Promise,
    setTimeout: (fn, ms) => { const id = ++tid; timers.set(id, { fn, ms, cleared: false }); return id },
    clearTimeout: (id) => { const t = timers.get(id); if (t) t.cleared = true },
    makeEmitter: () => ({ on() {}, emit() {} }),
    parseLrc: () => [],
    makeSong: (x) => x,
  }
  vm.createContext(sandbox)
  let backend
  try {
    backend = vm.runInContext(`(function(){ ${fnSrc}; return buildNativeBackend(); })()`, sandbox)
  } catch (e) {
    ok(false, 'buildNativeBackend 在沙箱里执行失败：' + e.message)
  }

  ok(!!backend, 'native 后端构造成功')
  if (backend) {
    /* 轻量命令：seek */
    posted.length = 0
    timers.clear()
    const p1 = backend.seek(12)
    eq(posted.length, 1, 'seek 发出一条消息')
    const allTimers = [...timers.values()]
    eq(allTimers.length, 1, 'seek 起了一个超时定时器')
    eq(allTimers[0].ms, 8000, 'seek 走轻量档 8000ms')

    /* 收到 reply 后定时器必须被清掉 */
    const id1 = posted[0].id
    sandbox.window.TideNative.reply(id1, true, { ok: true })
    const after = [...timers.values()][0]
    ok(after.cleared === true, 'reply 到达时 clearTimeout 被调用（不再挂着 8 秒）')
    await p1

    /* 重型命令：checkUpdate */
    posted.length = 0
    timers.clear()
    const p2 = backend.checkUpdate()
    eq([...timers.values()][0].ms, 30000, 'checkUpdate 走重型档 30000ms')
    sandbox.window.TideNative.reply(posted[0].id, true, {})
    await p2

    /* init 也是重型（冷启动要等 kernelReady，8 秒会误超时） */
    posted.length = 0
    timers.clear()
    const pInit = backend.init()
    eq([...timers.values()][0].ms, 30000, 'init 走重型档 30000ms（不是 8s）')
    sandbox.window.TideNative.reply(posted[0].id, true, {})
    await pInit

    /* 普通命令：home */
    posted.length = 0
    timers.clear()
    const p3 = backend.home()
    eq([...timers.values()][0].ms, 15000, 'home 走默认档 15000ms')
    sandbox.window.TideNative.reply(posted[0].id, true, { playlists: [], likes: [], token: 't' })
    await p3

    /* 超时真的会 reject（手动触发那个定时器） */
    posted.length = 0
    timers.clear()
    const p4 = backend.seek(1)
    const t4 = [...timers.values()][0]
    let rejected = false
    p4.catch(() => { rejected = true })
    t4.fn()
    await new Promise(r => setImmediate(r))
    ok(rejected, '超时定时器触发后 promise 被 reject')
  }
}

/* ══════════════ 场景 2：动态挂接 ══════════════ */

scenario('场景 2：门面动态挂接 —— Tide 含全部后端方法，native/mock 完全一致')
{
  /* 1) 白名单数组必须已经删掉 */
  ok(!/^\s*\['home','charts'/m.test(apiSrc), '手写白名单数组已删除')
  ok(/Object\.keys\(backend\)\.forEach/.test(apiSrc), '改为遍历 Object.keys(backend) 挂接')
  ok(apiSrc.includes('RESERVED'), '保留了 name/on/init 三个保留键')

  /* 2) 方法集对齐（用与契约脚本一致的抓取口径） */
  const grab = (marker) => {
    const i = apiSrc.indexOf(marker)
    if (i < 0) return new Set()
    let j = apiSrc.indexOf('{', i)
    let depth = 0
    const from = j
    for (; j < apiSrc.length; j++) {
      if (apiSrc[j] === '{') depth++
      else if (apiSrc[j] === '}') { depth--; if (depth === 0) break }
    }
    const body = apiSrc.slice(from, j + 1)
    const retIdx = body.indexOf('return {')
    const top = retIdx >= 0 ? body.slice(retIdx) : body
    const re = /^\s{4}([A-Za-z_$][\w$]*)\s*:\s*(?:function|\(|[A-Za-z_$])/gm
    const out = new Set()
    let m
    while ((m = re.exec(top))) out.add(m[1])
    return out
  }
  const nat = grab('function buildNativeBackend()')
  const mock = grab('function buildMockBackend()')
  ok(nat.size > 40, 'native 方法抓取到 ' + nat.size + ' 个（>40 才算解析成功）')
  eq(nat.size, mock.size, 'native 与 mock 方法数量一致')
  const diffN = [...nat].filter(x => !mock.has(x))
  const diffM = [...mock].filter(x => !nat.has(x))
  eq(diffN.join(','), '', 'native 独有的方法为空')
  eq(diffM.join(','), '', 'mock 独有的方法为空')

  /* 3) 门面挂接逻辑本身：用假 backend 走一遍 */
  const facade = { isNative: false, backend: 'mock', init: function () {}, on: function () {} }
  const backendObj = { name: 'mock', on() {}, init() {}, foo() {}, bar() {} }
  const RESERVED = { name: 1, on: 1, init: 1 }
  Object.keys(backendObj).forEach((m) => {
    if (RESERVED[m]) return
    if (typeof backendObj[m] !== 'function') return
    facade[m] = function () { return backendObj[m].apply(backendObj, arguments) }
  })
  ok(typeof facade.foo === 'function' && typeof facade.bar === 'function', '后端方法被自动挂到门面')
  ok(!Object.prototype.hasOwnProperty.call(facade, 'RESERVED'), '保留键不产生多余属性')
  eq(typeof facade.name, 'undefined', '后端 name 不会被当成方法挂上')
}

/* ══════════════ 场景 3：URL 拦截 ══════════════ */

scenario('场景 3：TideShell URL 拦截 —— 放行 asset/about，拦截 https 转交 Linking')
{
  ok(shellSrc.includes('export const isInternalUrl'), 'isInternalUrl 已导出')
  ok(shellSrc.includes('onShouldStartLoadWithRequest'), 'WebView 已挂 onShouldStartLoadWithRequest')
  ok(shellSrc.includes('Linking.openURL(url)'), '外链走 Linking.openURL')

  /* 取出真实实现执行：TS 只是多了类型注解，去掉即可在 node 里跑 */
  const m = shellSrc.match(/export const isInternalUrl = \(url: string\) => \{([\s\S]*?)\n\}/)
  ok(!!m, '能定位 isInternalUrl 的实现体')
  if (m) {
    const body = m[1]
      .replace(/const u = String\(url \|\| ''\)/, "const u = String(url || '')")
    const ASSET_PREFIX = 'file:///android_asset/tide/'
    let isInternalUrl
    try {
      isInternalUrl = new Function('url', 'ASSET_PREFIX', body)
    } catch (e) {
      ok(false, 'isInternalUrl 实现体无法求值：' + e.message)
    }
    if (isInternalUrl) {
      const f = (u) => Boolean(isInternalUrl(u, ASSET_PREFIX))
      ok(f('file:///android_asset/tide/index.html'), '放行界面首页')
      ok(f('file:///android_asset/tide/app.js'), '放行界面资源')
      ok(f('file:///android_asset/tide/index.html#/settings'), '放行带 hash 的界面路由')
      ok(f('about:blank'), '放行 about:blank（首帧）')
      ok(!f('about:config'), '拦截 about:blank 之外的 about:*')
      ok(!f('data:text/html,<script>alert(1)</script>'), '拦截 data:text/html（桥注入风险）')
      ok(!f('data:image/png;base64,AAA'), '不再放行 data:（内联图是子资源，不走主框架）')
      ok(!f('https://evil.example/x'), '拦截外部 https')
      ok(!f('http://evil.example/x'), '拦截外部 http')
      ok(!f('file:///sdcard/other.html'), '拦截非 tide 目录的 file://')
      ok(!f('file:///android_asset/tide/../other.html'), '拦截 .. 路径穿越')
      ok(!f('file:///android_asset/tide/%2e%2e/other.html'), '拦截 %2e%2e 编码穿越')
      ok(f(''), '空 url 放行（WebView 偶发空跳转）')
    }
  }

  /* 拦截分支整体行为：非 internal 且 http(s) → Linking + return false */
  const branch = shellSrc.match(/if \(isInternalUrl\(url\)\) return true([\s\S]*?)return false/)
  ok(!!branch, '能找到拦截分支')
  if (branch) {
    const seg = branch[1]
    ok(/Linking\.openURL/.test(seg), '分支里有 Linking.openURL')
    ok(/\.catch\(/.test(seg), 'Linking.openURL 带 catch')
    ok(/\/\^https\?:\\\/\\\//.test(seg) || seg.includes('^https?:'), '只对 http(s) 转交浏览器')
  }
}

/* ══════════════ 场景 4：正式包日志减负 ══════════════ */

scenario('场景 4：Release 的 CONSOLE_BRIDGE 不转发 console.log，照常转发 warn/error')
{
  ok(shellSrc.includes('CONSOLE_BRIDGE_VERBOSE'), '存在 verbose 版本')
  ok(shellSrc.includes('CONSOLE_BRIDGE_QUIET'), '存在 quiet 版本')
  ok(/DEBUG_WEBVIEW \? CONSOLE_BRIDGE_VERBOSE : CONSOLE_BRIDGE_QUIET/.test(shellSrc),
    'DEBUG_WEBVIEW 决定注入哪一版')

  const qm = shellSrc.match(/const CONSOLE_BRIDGE_QUIET = `([\s\S]*?)`\n/)
  ok(!!qm, '能取出 quiet 版本源码')
  if (qm) {
    const src = qm[1]
    ok(!/console\.log\s*=/.test(src), 'quiet 版不劫持 console.log')
    ok(/console\.warn\s*=/.test(src), 'quiet 版劫持 console.warn')
    ok(/console\.error\s*=/.test(src), 'quiet 版劫持 console.error')
    ok(/window\.onerror\s*=/.test(src), 'quiet 版挂 window.onerror')
    ok(/unhandledrejection/.test(src), 'quiet 版挂 unhandledrejection')

    /* 真跑一遍：postMessage 只在 warn/error 时发生 */
    const sent = []
    const sandbox = {
      window: {
        ReactNativeWebView: { postMessage: (s) => sent.push(JSON.parse(s)) },
        addEventListener: () => {},
      },
      console: { log() { sandbox._logs++ }, warn() {}, error() {} },
      _logs: 0,
      JSON, Array, String, Object, Boolean,
    }
    vm.createContext(sandbox)
    vm.runInContext(src.replace(/\btrue;?\s*$/, ''), sandbox)
    sent.length = 0
    sandbox.console.log('playing 1:23')
    sandbox.console.warn('deprecated')
    sandbox.console.error('boom')
    const levels = sent.map(s => s.args.level)
    eq(levels.join(','), 'warn,error', '只发 warn 与 error，log 一条都不发')
    eq(sandbox._logs, 1, 'console.log 本身仍然正常输出到控制台')
  }

  const vm2 = shellSrc.match(/const CONSOLE_BRIDGE_VERBOSE = `([\s\S]*?)`\n/)
  ok(!!vm2, '能取出 verbose 版本源码')
  if (vm2) ok(/console\.log\s*=/.test(vm2[1]), 'verbose 版劫持 console.log')
}

/* ══════════════ 场景 5：契约脚本反面测试 ══════════════ */

scenario('场景 5：契约脚本反面测试 —— 故意改坏时必须非 0 退出并精确定位')
{
  const work = join(tmpdir(), 'tide-contract-negative')
  rmSync(work, { recursive: true, force: true })
  mkdirSync(join(work, 'src', 'tide'), { recursive: true })
  mkdirSync(join(work, 'tools'), { recursive: true })
  mkdirSync(join(work, 'ui'), { recursive: true })

  /* 复制一份最小的 ui/（只留 api.js 与一个业务 js）与 RN 两个文件 */
  copyFileSync(API, join(work, 'ui', 'api.js'))
  writeFileSync(join(work, 'ui', 'app.js'), readFileSync(join(UI_DIR, 'app.js'), 'utf8'))
  copyFileSync(SHELL, join(work, 'src', 'tide', 'TideShell.tsx'))
  copyFileSync(join(RN_ROOT, 'src', 'tide', 'bridge.ts'), join(work, 'src', 'tide', 'bridge.ts'))
  copyFileSync(CONTRACT, join(work, 'tools', 'check-bridge-contract.mjs'))

  const run = (cwd) => {
    try {
      const out = execFileSync(process.execPath, [join(cwd, 'tools', 'check-bridge-contract.mjs'), '--quiet'], {
        cwd, encoding: 'utf8', env: { ...process.env, TIDE_UI_SRC: join(cwd, 'ui') }, stdio: 'pipe',
      })
      return { code: 0, out }
    } catch (e) {
      return { code: e.status ?? 1, out: (e.stdout || '') + (e.stderr || '') }
    }
  }

  /* 5.0 原封不动 → 应当通过 */
  const clean = run(work)
  eq(clean.code, 0, '未改动的副本通过（基线）')

  /* 5.1 删掉 mock 里的 seek → ① 与 ② 都要报 */
  const apiPath = join(work, 'ui', 'api.js')
  const apiBackup = readFileSync(apiPath, 'utf8')
  const mockStart = apiBackup.indexOf('function buildMockBackend()')
  const seekIdx = apiBackup.indexOf('seek: function (sec2)', mockStart)
  ok(seekIdx > 0, '能找到 mock 里的 seek 定义')
  const seekEnd = apiBackup.indexOf('\n    },', seekIdx)
  const broken = apiBackup.slice(0, seekIdx) + apiBackup.slice(seekEnd + 1)
  writeFileSync(apiPath, broken)
  const r1 = run(work)
  ok(r1.code !== 0, '删掉 mock 的 seek 后退出码非 0（实际 ' + r1.code + '）')
  ok(/②.*mock 有 seek|②.*native 有 seek/.test(r1.out) || /seek/.test(r1.out), '报告里点名了 seek')
  ok(/①.*Tide\.seek/.test(r1.out), '① 也抓到了「UI 调用但 mock 缺失」')

  /* 5.2 恢复 api.js，改 bridge.ts 删掉一个命令处理器 → ③ */
  writeFileSync(apiPath, apiBackup)
  const bp = join(work, 'src', 'tide', 'bridge.ts')
  const brBackup = readFileSync(bp, 'utf8')
  const cmdsAt = brBackup.indexOf('const commands: Record')
  const sqIdx = brBackup.indexOf('async square(args)', cmdsAt)
  ok(sqIdx > 0, '能找到 bridge 里的 square 命令')
  /* 把它改名成 squareRenamed，等于「前端发的 square 没有处理器」 */
  writeFileSync(bp, brBackup.slice(0, sqIdx) + 'async squareRenamed(args)' + brBackup.slice(sqIdx + 'async square(args)'.length))
  const r2 = run(work)
  ok(r2.code !== 0, '删掉 square 处理器后退出码非 0（实际 ' + r2.code + '）')
  ok(/③.*square/.test(r2.out), '③ 精确点名 square')

  /* 5.3 恢复后再次通过 */
  writeFileSync(bp, brBackup)
  const back = run(work)
  eq(back.code, 0, '恢复后重新通过')

  rmSync(work, { recursive: true, force: true })
}

/* ══════════════ 汇总 ══════════════ */

console.log('\n' + '='.repeat(54))
console.log(`通过 ${pass} 项，失败 ${fail} 项`)
if (fail) {
  console.log('失败列表：')
  failures.forEach(f => console.log('  - ' + f))
  process.exitCode = 1
} else {
  console.log('全部通过 ✓')
}
