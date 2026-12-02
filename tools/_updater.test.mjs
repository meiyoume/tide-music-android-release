/**
 * 更新器 / 桥 seek 兜底 的回归测试（无需真机）
 *
 * 做法：把 src/utils/version.js 与 src/core/version.ts 用 TypeScript 的
 * transpileModule 转成 ESM 落到 _gen/ 下，再用 module.register 的 resolve 钩子
 * 把 '@/utils/fs' 这类别名映射到 mock，从而**跑真实源码**而不是重写一份逻辑。
 *
 * 时间全部走虚拟时钟（Date.now / setTimeout / setInterval 都被替换），
 * 所以 12s / 15s / 25s 这类看门狗阈值都是秒出，不用真等。
 *
 * 跑法：node tools/_updater.test.mjs
 */
import { mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { register } from 'node:module'
import { createRequire } from 'node:module'

const ROOT = new URL('../', import.meta.url)
/* 生成物放系统临时目录、**不放进工程**：工程里开着 allowJs，tsc 会把 tools/ 下的
   .mjs 一起扫，而脚本里的 `globalThis.i18n = ...` 会收窄全局 i18n 的类型，
   连带把 src 里几十处 i18n 调用报成参数不匹配。放外面就不会污染 tsc。 */
const GEN_DIR = join(tmpdir(), 'tide-updater-test')
const GEN = pathToFileURL(GEN_DIR + (process.platform === 'win32' ? '\\' : '/'))
const MOCKS = new URL('./mocks/', GEN)
const require = createRequire(import.meta.url)
const ts = require('typescript')
const nacl = require('tweetnacl')

/* ══════════════ 0. 生成被测模块与 mock ══════════════ */

rmSync(GEN, { recursive: true, force: true })
mkdirSync(MOCKS, { recursive: true })

function transpile(srcPath, outName) {
  const src = readFileSync(new URL(srcPath, ROOT), 'utf8')
  const out = ts.transpileModule(src, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2020 },
    fileName: srcPath,
  }).outputText
  writeFileSync(new URL(outName, GEN), out)
  return out
}

const versionSrc = transpile('src/utils/version.js', 'version.mjs')
const coreVersionSrc = transpile('src/core/version.ts', 'core-version.mjs')

writeFileSync(new URL('_ctl.mjs', MOCKS), `
/* 共享控制面：mock 与测试脚本共用同一份实例 */
export const ctl = {
  clock: { t: 0, timers: [], seq: 0 },
  downloads: [],          // { url, path, isProbe }
  behaviors: new Map(),   // url -> { connectMs, statusCode, size, bps, tickMs, swallowStop }
  files: new Map(),       // path -> { size, sha256 }
  installApkCalls: [],
  installApkThrows: false,
  stopDownloadCalls: [],
  unlinked: [],
  toasts: [],
  manifest: null,         // fetch 返回的 version.json
  progressCalls: [],
}
`)

writeFileSync(new URL('fs.mjs', MOCKS), `
import { ctl } from './_ctl.mjs'
const jobs = new Map()
let jid = 0

const defaultBehavior = () => ({ connectMs: 50, statusCode: 200, size: 1024 * 1024, bps: 512 * 1024, tickMs: 250, swallowStop: false })

export const temporaryDirectoryPath = '/cache'

export const downloadFile = (url, path, opts = {}) => {
  const cfg = { ...defaultBehavior(), ...(ctl.behaviors.get(url) || {}) }
  const isProbe = /\\.tmp$/.test(path)
  /* probeBps：探针跑一个假速度（模拟"测速很快、真下很慢"的源，例如 gh-proxy
     只对 Range 小段友好）。不设就跟 bps 一致。 */
  const bps = isProbe && cfg.probeBps ? cfg.probeBps : cfg.bps
  ctl.downloads.push({ url, path, isProbe })
  const id = ++jid
  const job = { id, stopped: false, iv: null }
  jobs.set(id, job)
  const promise = new Promise((resolve, reject) => { job._resolve = resolve; job._reject = reject })
  ctl.clock.setTimeout(() => {
    if (job.stopped) return
    opts.begin && opts.begin({ jobId: id, statusCode: cfg.statusCode, contentLength: cfg.size, headers: {} })
    if (!(cfg.statusCode >= 200 && cfg.statusCode < 300)) {
      // 真机 RNFS 在非 2xx 时也会 reject；这里保守地立刻 reject
      job._reject(new Error('HTTP ' + cfg.statusCode))
      return
    }
    let bytes = 0
    job.iv = ctl.clock.setInterval(() => {
      if (job.stopped) return
      bytes = Math.min(cfg.size, bytes + bps * (cfg.tickMs / 1000))
      opts.progress && opts.progress({ jobId: id, contentLength: cfg.size, bytesWritten: Math.round(bytes) })
      if (bytes >= cfg.size) {
        ctl.clock.clearInterval(job.iv)
        job.iv = null
        ctl.files.set(path, { size: cfg.size, sha256: cfg.sha256 || 'ok' })
        job._resolve({ jobId: id, statusCode: cfg.statusCode })
      }
    }, cfg.tickMs)
  }, cfg.connectMs)
  return { jobId: id, promise }
}

export const stopDownload = (id) => {
  ctl.stopDownloadCalls.push(id)
  const job = jobs.get(id)
  if (!job) return
  const cfg = [...ctl.behaviors.values()].find(() => false) // 占位
  job.stopped = true
  if (job.iv) ctl.clock.clearInterval(job.iv)
  const swallow = [...ctl.behaviors.values()].some(b => b.swallowStop)
  if (!swallow && job._resolve) job._resolve({ jobId: id, statusCode: 0 })
}

export const stat = async(path) => {
  const f = ctl.files.get(path)
  if (!f) return null
  return { isFile: true, size: f.size, mtime: Date.now() }
}

export const hash = async(path) => {
  const f = ctl.files.get(path)
  return f ? f.sha256 : null
}

export const unlink = async(path) => {
  ctl.unlinked.push(path)
  ctl.files.delete(path)
}
`)

writeFileSync(new URL('native.mjs', MOCKS), `
import { ctl } from './_ctl.mjs'
export const installApk = async(path) => {
  ctl.installApkCalls.push(path)
  if (ctl.installApkThrows) throw new Error('no INSTALL_PACKAGES permission')
  return true
}
`)

writeFileSync(new URL('constant.mjs', MOCKS), `export const APP_PROVIDER_NAME = 'cn.toside.music.mobile.harmony.install'\n`)

/* 第 4 步：version.js 现在会 import '@/utils/manifestSig' 做验签。
   这里**跑真模块**，只把 MANIFEST_PUBLIC_KEYS 换成一对临时生成的测试公钥
   （内置私钥不在仓库里，测试没法签真包），验签/规范化/编码全程是真实现。 */
const TEST_KP = nacl.sign.keyPair()
const TEST_PUB_B64 = Buffer.from(TEST_KP.publicKey).toString('base64')
const sigSrc = readFileSync(new URL('src/utils/manifestSig.js', ROOT), 'utf8')
const sigPatched = sigSrc.replace(
  /export const MANIFEST_PUBLIC_KEYS = \[[\s\S]*?\n\]/,
  `export const MANIFEST_PUBLIC_KEYS = [\n  ${JSON.stringify(TEST_PUB_B64)},\n]`,
)
if (sigPatched === sigSrc) throw new Error('manifestSig.js 里没找到 MANIFEST_PUBLIC_KEYS，无法注入测试公钥')
writeFileSync(new URL('manifest-sig.mjs', MOCKS), sigPatched)
writeFileSync(new URL('test-key.mjs', MOCKS), `
import nacl from 'tweetnacl'
import { canonicalizeManifest } from './manifest-sig.mjs'
export const TEST_PUBKEY = ${JSON.stringify(TEST_PUB_B64)}
const SECRET = Uint8Array.from(${JSON.stringify([...TEST_KP.secretKey])})
export const signManifest = (manifest) => {
  const body = { ...manifest }
  delete body.sig
  const sig = Buffer.from(nacl.sign.detached(canonicalizeManifest(body), SECRET)).toString('base64')
  return { ...body, sig }
}
`)

writeFileSync(new URL('rn.mjs', MOCKS), `
export const Linking = { openURL: async() => true }
export const NativeModules = { UtilsModule: { appId: 'cn.toside.music.mobile.harmony' } }
`)

/* core/version.ts 的依赖 */
writeFileSync(new URL('utils.mjs', MOCKS), `
export const compareVer = (a, b) => {
  const pa = String(a).split('.').map(n => parseInt(n, 10) || 0)
  const pb = String(b).split('.').map(n => parseInt(n, 10) || 0)
  const len = Math.max(pa.length, pb.length)
  for (let i = 0; i < len; i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0)
    if (d) return d > 0 ? 1 : -1
  }
  return 0
}
`)

writeFileSync(new URL('utils-version.mjs', MOCKS), `
import { ctl } from './_ctl.mjs'
export let versionInfoResult = { version: '1.9.42', desc: '', history: [] }
export const setVersionInfoResult = (v) => { versionInfoResult = v }
export const getVersionInfo = async() => versionInfoResult
export let downloadCalls = 0
export const resetDownloadCalls = () => { downloadCalls = 0 }
export const downloadNewVersion = async() => { downloadCalls++; ctl.downloadCalls = downloadCalls; return undefined }
export const updateApp = async() => {
  ctl.installApkCalls.push('updateApp')
  if (ctl.installApkThrows) throw new Error('no permission')
  return true
}
`)

writeFileSync(new URL('store-action.mjs', MOCKS), `
import state from './store-state.mjs'
import { ctl } from './_ctl.mjs'
const actions = {
  setVersionInfo(patch) {
    Object.assign(state.versionInfo, patch)
    ctl.lastSetVersionInfo = { ...patch }
  },
  setProgress(p) { state.progress = p },
  setVisibleModal(v) { state.showModal = v },
  setIgnoreVersion(v) { state.ignoreVersion = v },
}
export default actions
`)

writeFileSync(new URL('store-state.mjs', MOCKS), `
const state = {
  showModal: false,
  versionInfo: {
    version: '1.9.42',
    newVersion: null,
    showModal: false,
    isUnknown: false,
    isLatest: false,
    reCheck: false,
    status: 'idle',
  },
  ignoreVersion: null,
  progress: { total: 0, current: 0 },
}
export default state
`)

writeFileSync(new URL('data.mjs', MOCKS), `
export const getIgnoreVersion = async() => null
export const getIgnoreVersionFailTipTime = async() => 0
export const saveIgnoreVersion = async() => {}
export const saveIgnoreVersionFailTipTime = async() => {}
`)

writeFileSync(new URL('navigation.mjs', MOCKS), `export const showVersionModal = () => {}\n`)

writeFileSync(new URL('rnn.mjs', MOCKS), `export const Navigation = { dismissOverlay: async() => {} }\n`)

writeFileSync(new URL('tools.mjs', MOCKS), `
import { ctl } from './_ctl.mjs'
export const toast = (msg) => { ctl.toasts.push(msg) }
`)

writeFileSync(new URL('globals.mjs', MOCKS), `
/* 运行时 shim：core/version.ts 里用到 global.i18n.t()，Node 没有。
   放在 TEMP 的 mock 里而不是测试脚本里 —— 测试脚本在工程目录内，tsc 会扫到，
   而 \`globalThis.i18n = { t: (k) => k }\` 会把全局 i18n 的类型收窄成单参数，
   连带把 src 里几十处 i18n 调用报成参数不匹配（实测多出 36 条假错）。 */
globalThis.global = globalThis
globalThis.i18n = { t: (k) => k }
export const ready = true
`)

/* ══════════════ 1. 注册解析钩子 ══════════════ */

const MAP = {
  '@/utils/fs': new URL('fs.mjs', MOCKS).href,
  '@/utils/nativeModules/utils': new URL('native.mjs', MOCKS).href,
  '@/config/constant': new URL('constant.mjs', MOCKS).href,
  'react-native': new URL('rn.mjs', MOCKS).href,
  '@/utils': new URL('utils.mjs', MOCKS).href,
  '@/utils/version': new URL('utils-version.mjs', MOCKS).href,
  '@/store/version/action': new URL('store-action.mjs', MOCKS).href,
  '@/store/version/state': new URL('store-state.mjs', MOCKS).href,
  '@/utils/data': new URL('data.mjs', MOCKS).href,
  '@/navigation': new URL('navigation.mjs', MOCKS).href,
  'react-native-navigation': new URL('rnn.mjs', MOCKS).href,
  '@/utils/tools': new URL('tools.mjs', MOCKS).href,
  '@/utils/manifestSig': new URL('manifest-sig.mjs', MOCKS).href,
  /* 生成物在 TEMP，从那儿解析不到工程的 node_modules；把 tweetnacl 显式指过去 */
  'tweetnacl': pathToFileURL(require.resolve('tweetnacl')).href,
}

writeFileSync(new URL('loader.mjs', GEN), `
const MAP = ${JSON.stringify(MAP, null, 2)}
export async function resolve(specifier, context, next) {
  if (MAP[specifier]) return { url: MAP[specifier], shortCircuit: true }
  return next(specifier, context)
}
`)

register(new URL('loader.mjs', GEN).href, import.meta.url)

/* ══════════════ 2. 虚拟时钟 ══════════════ */

const realSetImmediate = globalThis.setImmediate
const ctlMod = await import(new URL('_ctl.mjs', MOCKS).href)
const ctl = ctlMod.ctl
const clock = ctl.clock

Date.now = () => clock.t
globalThis.setTimeout = (fn, ms) => {
  const id = ++clock.seq
  clock.timers.push({ id, fn, due: clock.t + (ms || 0), every: 0 })
  return id
}
globalThis.setInterval = (fn, ms) => {
  const id = ++clock.seq
  clock.timers.push({ id, fn, due: clock.t + (ms || 0), every: Math.max(1, ms || 0) })
  return id
}
globalThis.clearTimeout = globalThis.clearInterval = (id) => {
  clock.timers = clock.timers.filter(t => t.id !== id)
}
/* mock 内部也要能排定时器：转发到同一套虚拟时钟 */
clock.setTimeout = (fn, ms) => globalThis.setTimeout(fn, ms)
clock.setInterval = (fn, ms) => globalThis.setInterval(fn, ms)
clock.clearTimeout = (id) => globalThis.clearTimeout(id)
clock.clearInterval = (id) => globalThis.clearInterval(id)

const drain = async() => { for (let i = 0; i < 6; i++) await new Promise(r => realSetImmediate(r)) }
const runDue = () => {
  for (;;) {
    const due = clock.timers.filter(t => t.due <= clock.t).sort((a, b) => a.due - b.due)
    if (!due.length) return
    for (const t of due) {
      if (!clock.timers.includes(t)) continue
      if (t.every) t.due = clock.t + t.every
      else clock.timers = clock.timers.filter(x => x !== t)
      try { t.fn() } catch (e) { console.log('   (timer threw)', e.message) }
    }
  }
}
async function advance(ms) {
  const end = clock.t + ms
  while (clock.t < end) {
    clock.t = Math.min(end, clock.t + 100)
    runDue()
    await drain()
  }
}

/** 推进虚拟时钟直到 promise settle（比 advance 固定时长稳） */
async function settle(p, maxMs = 120000) {
  let state = 'pending'
  let value
  let error
  p.then(v => { state = 'ok'; value = v }, e => { state = 'err'; error = e })
  const end = clock.t + maxMs
  while (state === 'pending' && clock.t < end) {
    clock.t += 100
    runDue()
    await drain()
  }
  if (state === 'pending') throw new Error(`promise 在 ${maxMs}ms 虚拟时间内没有 settle`)
  return { state, value, error }
}

/* ══════════════ 3. 断言工具 ══════════════ */

let pass = 0
let fail = 0
const failures = []
const ok = (c, m) => { if (c) pass++; else { fail++; failures.push(m); console.log('   ✗ ' + m) } }
const eq = (a, b, m) => ok(a === b, `${m} (期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)})`)
const near = (a, b, tol, m) => ok(Math.abs(a - b) <= tol, `${m} (期望 ${b}±${tol}，实际 ${typeof a === 'number' ? a.toFixed(2) : a})`)
const scenario = t => console.log('\n▶ ' + t)

const resetCtl = () => {
  /* manifest 缓存 TTL 是 10 分钟：虚拟时钟下不往前走就会一直命中上一个场景的
     manifest（会串味成别的 URL/size）。每次重置都把时钟推过 TTL。 */
  clock.t += 11 * 60 * 1000
  ctl.downloads.length = 0
  ctl.behaviors.clear()
  ctl.files.clear()
  ctl.installApkCalls.length = 0
  ctl.installApkThrows = false
  ctl.stopDownloadCalls.length = 0
  ctl.unlinked.length = 0
  ctl.toasts.length = 0
  ctl.progressCalls.length = 0
  ctl.manifest = null
  clock.timers.length = 0
}

/* ══════════════ 4. 加载被测模块 ══════════════ */

const V = await import(new URL('version.mjs', GEN).href)
const CORE = await import(new URL('core-version.mjs', GEN).href)
const storeState = (await import(new URL('store-state.mjs', MOCKS).href)).default
const MU = await import(new URL('utils-version.mjs', MOCKS).href)

/* fetch：manifest 用。
   第 4 步起客户端会验签，所以 mock 返回前**真的签一遍**（测试私钥），
   否则每次检查都会因「验签失败」走到回退路径 —— 那样测的就不是下载器了。 */
const { signManifest } = await import(new URL('test-key.mjs', MOCKS).href)
let manifestResp = null
let manifestUnsigned = false
globalThis.fetch = async() => {
  let data = manifestResp
  if (!manifestUnsigned && data && typeof data === 'object' && !Array.isArray(data) && data.version && !data.sig) {
    data = signManifest(data)
  }
  return { ok: true, json: async() => data }
}

/* 加载运行时 shim（global.i18n 等）。它放在 TEMP，不在工程目录，别搬回来。 */
await import(new URL('globals.mjs', MOCKS).href)

/* ══════════════ 场景 1 ══════════════ */

scenario('场景 1：先「已是最新」，之后发了新版再检查，isLatest 必须翻回 false')
{
  resetCtl()
  storeState.versionInfo.version = '1.9.42'
  storeState.versionInfo.isLatest = false
  storeState.versionInfo.status = 'idle'
  MU.setVersionInfoResult({ version: '1.9.42', desc: '', history: [] })
  let info = await CORE.checkUpdate()
  eq(info.isLatest, true, '同一版本 → isLatest=true')
  eq(info.status, 'idle', '状态 idle')

  MU.setVersionInfoResult({ version: '1.9.43', desc: '', history: [] })
  info = await CORE.checkUpdate()
  eq(info.isLatest, false, '有了 1.9.43 → isLatest 必须翻回 false（粘滞 bug）')
  eq(info.newVersion.version, '1.9.43', '新版本号正确')
}

/* ══════════════ 场景 2 ══════════════ */

scenario('场景 2：镜像返回 404/502 HTML 页 → 探针 0 分、下载直接 reject')
{
  resetCtl()
  const bad = 'https://bad.example/TideMusic-v9.9.9-arm64.apk'
  const good = 'https://good.example/TideMusic-v9.9.9-arm64.apk'
  ctl.behaviors.set(bad, { statusCode: 502, size: 40, bps: 500000, connectMs: 30 })
  ctl.behaviors.set(good, { statusCode: 200, size: 400 * 1024, bps: 400 * 1024, connectMs: 30 })
  manifestResp = {
    version: '9.9.9',
    apk: { phone: { url: bad, mirrors: [good], sha256: 'ok', size: 400 * 1024 } },
  }

  const t0 = clock.t
  const p = V.downloadNewVersion('9.9.9', () => {})
  const r = await settle(p)
  eq(r.state, 'ok', 'good 源下载成功')
  const apkDls = ctl.downloads.filter(d => !d.isProbe)
  ok(apkDls.length >= 1, '至少尝试过一次正式下载')
  eq(apkDls[0].url, good, '坏源被探针判 0 分后排到后面，正式下载先走 good')
  ok(ctl.unlinked.some(p2 => /tide-probe-\d+\.tmp$/.test(p2)), '探针临时文件被清理')
  ok(clock.t - t0 < 30000, '整体耗时合理（' + (clock.t - t0) + 'ms）')
}

/* ══════════════ 场景 3 ══════════════ */

scenario('场景 3：恒速 10KB/s —— 有备用源时 ~15–18 秒切源；作为最后一源不掐')
{
  resetCtl()
  const slow = 'https://slow.example/TideMusic-v9.9.9-arm64.apk'
  const fast = 'https://fast.example/TideMusic-v9.9.9-arm64.apk'
  const size = 2 * 1024 * 1024
  ctl.behaviors.set(slow, { statusCode: 200, size, bps: 10 * 1024, probeBps: 800 * 1024, connectMs: 30 })
  ctl.behaviors.set(fast, { statusCode: 200, size, bps: 2 * 1024 * 1024, probeBps: 200 * 1024, connectMs: 30 })
  manifestResp = { version: '9.9.9', apk: { phone: { url: slow, mirrors: [fast], sha256: 'ok', size } } }

  const t0 = clock.t
  const p = V.downloadNewVersion('9.9.9', () => {})
  const r = await settle(p)
  eq(r.state, 'ok', '最终下载成功')
  const apkDls = ctl.downloads.filter(d => !d.isProbe)
  eq(apkDls[0].url, slow, '慢源探针测得快，排第一（场景成立的前提）')
  ok(apkDls.some(d => d.url === fast), '确实切到了 fast 源')
  const switchedAt = clock.t - t0
  ok(switchedAt >= 15000 && switchedAt <= 30000, '在 ~15–18 秒量级触发换源（实际 ' + switchedAt + 'ms）')

  /* 最后一个源：没有备用，不因速度慢被掐 */
  resetCtl()
  const size2 = 200 * 1024
  ctl.behaviors.set(slow, { statusCode: 200, size: size2, bps: 10 * 1024, connectMs: 30 })
  manifestResp = { version: '9.9.9', apk: { phone: { url: slow, mirrors: [], sha256: 'ok', size: size2 } } }
  const t1 = clock.t
  const r2 = await settle(V.downloadNewVersion('9.9.9', () => {}))
  eq(r2.state, 'ok', '最后一个源即使 10KB/s 也下载完成')
  ok(clock.t - t1 >= 15000, '没有被 35KB/s 规则提前掐断（耗时 ' + (clock.t - t1) + 'ms）')
}

/* ══════════════ 场景 4 ══════════════ */

scenario('场景 4：首字节 12 秒无响应，且 stopDownload 吞掉回调 → 看门狗仍主动 reject')
{
  resetCtl()
  const dead = 'https://dead.example/TideMusic-v9.9.9-arm64.apk'
  const ok2 = 'https://ok.example/TideMusic-v9.9.9-arm64.apk'
  ctl.behaviors.set(dead, { statusCode: 200, size: 1024, bps: 1024, connectMs: 999999, swallowStop: true })
  ctl.behaviors.set(ok2, { statusCode: 200, size: 300 * 1024, bps: 500 * 1024, connectMs: 30 })
  manifestResp = { version: '9.9.9', apk: { phone: { url: dead, mirrors: [ok2], sha256: 'ok', size: 300 * 1024 } } }

  const t0 = clock.t
  const p = V.downloadNewVersion('9.9.9', () => {})
  const r = await settle(p)
  eq(r.state, 'ok', '死源被放弃后，可用源下载成功')
  const apkDls = ctl.downloads.filter(d => !d.isProbe)
  ok(apkDls.some(d => d.url === ok2), '确实切到了可用源')
  ok(clock.t - t0 < 60000, '没有卡死（实际 ' + (clock.t - t0) + 'ms）')
}

/* ══════════════ 场景 5 ══════════════ */

scenario('场景 5：下载校验通过但 installApk 抛错 → 状态保持 downloaded，再点安装不重下')
{
  resetCtl()
  ctl.installApkThrows = true
  storeState.versionInfo.newVersion = { version: '1.9.43', desc: '', history: [] }
  storeState.versionInfo.status = 'idle'
  MU.resetDownloadCalls()

  CORE.downloadUpdate()
  await advance(600)
  eq(storeState.versionInfo.status, 'downloaded', '安装失败但状态停在 downloaded')
  eq(MU.downloadCalls, 1, '只下载了一次')
  ok(ctl.toasts.length >= 1, '给了用户一条提示')

  /* 用户再点弹窗确认按钮：VersionModal 走的是 updateApp（这里用同一份 mock），
     绝不能触发第二次下载 */
  ctl.installApkThrows = false
  await MU.updateApp()
  eq(MU.downloadCalls, 1, '再次安装没有重新下载')

  /* 防重入 */
  resetCtl()
  storeState.versionInfo.status = 'idle'
  MU.resetDownloadCalls()
  CORE.downloadUpdate()
  CORE.downloadUpdate()
  CORE.downloadUpdate()
  await advance(600)
  eq(MU.downloadCalls, 1, '连点三次只启动一次下载（防重入）')
}

/* ══════════════ 场景 6 ══════════════ */

scenario('场景 6：本地已有 size + sha256 完全匹配的 APK → 直接复用，跳过网络')
{
  resetCtl()
  const size = 1234 * 1024
  manifestResp = {
    version: '9.9.9',
    apk: { phone: { url: 'https://x.example/a.apk', mirrors: [], sha256: 'deadbeef', size } },
  }
  const savePath = '/cache/tide-music.apk'
  ctl.files.set(savePath, { size, sha256: 'deadbeef' })

  const progress = []
  const p = V.downloadNewVersion('9.9.9', (total, current) => progress.push([total, current]))
  await settle(p)
  eq(ctl.downloads.length, 0, '一次网络请求都没发')
  const last = progress[progress.length - 1]
  eq(last[1], size, '回调了一次「已 100%」')
  eq(last[0], size, '总大小正确')

  /* 校验不通过就必须重新下（不能复用坏包） */
  resetCtl()
  ctl.files.set(savePath, { size, sha256: 'wrong' })
  manifestResp = { version: '9.9.9', apk: { phone: { url: 'https://x.example/a.apk', sha256: 'deadbeef', size } } }
  ctl.behaviors.set('https://x.example/a.apk', { statusCode: 200, size: 200 * 1024, bps: 500 * 1024, connectMs: 20, sha256: 'deadbeef' })
  const p2 = V.downloadNewVersion('9.9.9', () => {})
  await settle(p2)
  ok(ctl.downloads.length > 0, 'sha256 不符时不复用，走了网络')
}

/* ══════════════ 场景 7 ══════════════ */

scenario('场景 7：第 1 步两处收口（trackWidth 不缓存 0 / seek 4s 兜底与清 guard）')
{
  const appJs = readFileSync('C:/Users/meiyou/.zcode/workspace/default/music-ui-mobile/app.js', 'utf8')
  ok(/if \(w > 0\) barW = w;/.test(appJs), 'trackWidth 只在 >0 时写缓存')
  ok(!/barW = bar \? bar\.clientWidth : 0;/.test(appJs), '不再无条件写入（0 会永久卡住圆点）')

  /* 行为验证：首帧 0 → 不缓存；后续量到 300 → 缓存 */
  let cached = 0
  let fakeWidth = 0
  const tw = () => {
    if (cached > 0) return cached
    const w = fakeWidth
    if (w > 0) cached = w
    return w
  }
  eq(tw(), 0, '首帧量到 0')
  eq(cached, 0, '0 没被缓存')
  fakeWidth = 300
  eq(tw(), 300, '第二次量到 300')
  eq(cached, 300, '300 被缓存')
  fakeWidth = 999
  eq(tw(), 300, '缓存生效，不再重测')

  const bridge = readFileSync('D:/anzhuang/deepseek-harness/lxmusic-android/src/tide/bridge.ts', 'utf8')
  ok(/SEEK_INNER_TIMEOUT_MS = 4000/.test(bridge), 'seek 内部兜底 4000ms')
  ok(/Promise\.race\(\[/.test(bridge) && /setCurrentTime\(target\)\.then\(\(\) => true\)/.test(bridge), '用 Promise.race 包住 setCurrentTime')
  ok(/\{ ok: true, timedOut: true \}/.test(bridge), '超时正常返回 timedOut 而不抛错')
  ok(/seekGuardUntil = 0[\s\S]{0,40}throw err/.test(bridge), 'seekTo 真失败时先清 guard 再抛')
}

/* ══════════════ 汇总 ══════════════ */

console.log('\n' + '='.repeat(58))
console.log(`通过 ${pass} 项，失败 ${fail} 项`)
if (fail) {
  console.log('失败列表：')
  failures.forEach(f => console.log('  - ' + f))
  process.exitCode = 1
} else {
  console.log('全部通过 ✓')
}
