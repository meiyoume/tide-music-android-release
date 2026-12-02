/**
 * version.json Ed25519 签名校验 回归测试（无需真机）
 *
 * 覆盖第 4 步要求的 6 个场景：
 *   1. `sign-manifest.mjs --sign` 签一份临时副本 → `--verify` 通过，且客户端
 *      `verifyManifestSignature` 也通过（发版工具与客户端口径一致）
 *   2. 改缩进 / 改键顺序 / 加换行 → 仍然验过（规范化生效，不是逐字节比对）
 *   3. 投毒演练：源 A 是签过名的 1.9.43，源 B 伪造 9.9.9（无签名 / 垃圾签名 /
 *      攻击者自己的密钥）→ `getVersionInfo()` 必须取 A
 *   4. 篡改任意一个字符（sha256 / url / size / version）→ 全部被拒
 *   5. 所有源都没签名 / 都被改过 → `getVersionInfo()` 抛错后回退 Releases API
 *   6. 多公钥轮换：第二个公钥在 MANIFEST_PUBLIC_KEYS 里也能通过
 *
 * 做法与 `_updater.test.mjs` 相同：TypeScript 转译**真源码**到系统临时目录，
 * 用 module.register 把 `@/utils/fs` 之类映射成 mock。生成物放 TEMP 是为了
 * 不污染 `tsc --noEmit`（工程开着 allowJs，会扫 tools/ 下的 .mjs）。
 *
 * 跑法：node tools/_manifest-sig.test.mjs
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, copyFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { register, createRequire } from 'node:module'
import { execFileSync } from 'node:child_process'

const ROOT = new URL('../', import.meta.url)
const ROOT_DIR = new URL('.', ROOT).pathname.replace(/^\/([A-Za-z]:)/, '$1')
const GEN_DIR = join(tmpdir(), 'tide-manifest-sig-test')
const GEN = pathToFileURL(GEN_DIR + (process.platform === 'win32' ? '\\' : '/'))
const MOCKS = new URL('./mocks/', GEN)
const require = createRequire(import.meta.url)
const ts = require('typescript')
const nacl = require('tweetnacl')

const SIGN_CLI = join(ROOT_DIR, 'tools', 'sign-manifest.mjs')
const STAGING_MANIFEST = join(ROOT_DIR, 'build-staging', 'version-1.9.42.json')

/* ══════════════ 0. 断言工具 ══════════════ */

let pass = 0
let fail = 0
const failures = []
const ok = (c, m) => { if (c) pass++; else { fail++; failures.push(m); console.log('   ✗ ' + m) } }
const eq = (a, b, m) => ok(a === b, `${m} (期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)})`)
const scenario = t => console.log('\n▶ ' + t)

/* ══════════════ 1. 生成被测模块与 mock ══════════════ */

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

transpile('src/utils/version.js', 'version.mjs')

/* ── 测试密钥对：内置私钥不在仓库，只能用临时密钥 + 注入公钥 ── */

const TEST_KP = nacl.sign.keyPair()
const TEST_PUB = Buffer.from(TEST_KP.publicKey).toString('base64')
/* 轮换场景要的第二把密钥 */
const ROT_KP = nacl.sign.keyPair()
const ROT_PUB = Buffer.from(ROT_KP.publicKey).toString('base64')
/* 「攻击者」的密钥对：签名格式完全合法，但公钥不在白名单里 */
const EVIL_KP = nacl.sign.keyPair()

const b64 = (bytes) => Buffer.from(bytes).toString('base64')

/* 复制真实现，只替换公钥数组（验签/规范化/编码全是真代码） */
const sigSrc = readFileSync(new URL('src/utils/manifestSig.js', ROOT), 'utf8')
const sigPatched = sigSrc.replace(
  /export const MANIFEST_PUBLIC_KEYS = \[[\s\S]*?\n\]/,
  `export const MANIFEST_PUBLIC_KEYS = [\n  ${JSON.stringify(TEST_PUB)},\n  ${JSON.stringify(ROT_PUB)},\n]`,
)
if (sigPatched === sigSrc) {
  console.error('✗ manifestSig.js 里没找到 MANIFEST_PUBLIC_KEYS，无法注入测试公钥')
  process.exit(1)
}
writeFileSync(new URL('manifest-sig.mjs', MOCKS), sigPatched)

/* 供测试脚本自己用的签名器（与 CLI 用的是同一个规范化实现） */
writeFileSync(new URL('signer.mjs', MOCKS), `
import nacl from 'tweetnacl'
import { canonicalizeManifest } from './manifest-sig.mjs'
const mk = (secretArr) => (manifest) => {
  const body = { ...manifest }
  delete body.sig
  return { ...body, sig: Buffer.from(nacl.sign.detached(canonicalizeManifest(body), Uint8Array.from(secretArr))).toString('base64') }
}
export const signWithTestKey = mk(${JSON.stringify([...TEST_KP.secretKey])})
export const signWithRotatedKey = mk(${JSON.stringify([...ROT_KP.secretKey])})
export const signWithEvilKey = mk(${JSON.stringify([...EVIL_KP.secretKey])})
`)

/* ── 依赖 mock（与 _updater.test.mjs 同口径，只要能加载 version.js 即可） ── */

writeFileSync(new URL('fs.mjs', MOCKS), `
export const probeCalls = []
export const temporaryDirectoryPath = '/cache'
export const downloadFile = (url) => {
  probeCalls.push(url)
  const p = Promise.resolve()
  p.catch(() => {})
  return { jobId: 1, promise: p }
}
export const stopDownload = () => {}
export const stat = async() => null
export const hash = async() => null
export const unlink = async() => {}
`)
writeFileSync(new URL('native.mjs', MOCKS), `export const installApk = async() => true\n`)
writeFileSync(new URL('constant.mjs', MOCKS), `export const APP_PROVIDER_NAME = 'x'\n`)
writeFileSync(new URL('rn.mjs', MOCKS), `
export const Linking = { openURL: async() => true }
export const NativeModules = { UtilsModule: { appId: 'cn.toside.music.mobile.harmony' } }
`)

const MAP = {
  '@/utils/fs': new URL('fs.mjs', MOCKS).href,
  '@/utils/nativeModules/utils': new URL('native.mjs', MOCKS).href,
  '@/config/constant': new URL('constant.mjs', MOCKS).href,
  'react-native': new URL('rn.mjs', MOCKS).href,
  '@/utils/manifestSig': new URL('manifest-sig.mjs', MOCKS).href,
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

/* ══════════════ 2. 加载被测模块 ══════════════ */

const SIG = await import(new URL('manifest-sig.mjs', MOCKS).href)
const SIGNER = await import(new URL('signer.mjs', MOCKS).href)
const V = await import(new URL('version.mjs', GEN).href)

/* 7 个 manifest 源并发拉取：mock fetch 按 URL 返回不同内容。
   `srcs` = Map<源序号, 返回对象>，未登记的源一律 404（模拟「那个源没被劫持，
   但它没内容/挂了」）。源序号按 MANIFEST_URLS 的顺序（见 version.js）。 */
let srcs = new Map()
let releaseApiResp = []
globalThis.fetch = async(url) => {
  const u = String(url)
  if (u.includes('api.github.com')) {
    return { ok: true, json: async() => releaseApiResp }
  }
  /* 用源前缀匹配，避免 ?t= 时间戳干扰 */
  for (const [key, data] of srcs) {
    if (u.startsWith(key)) {
      if (data === null) return { ok: false, status: 404, json: async() => ({}) }
      return { ok: true, json: async() => (typeof data === 'function' ? data() : data) }
    }
  }
  return { ok: false, status: 404, json: async() => ({}) }
}

const SRC = {
  jsdelivrFastly: 'https://fastly.jsdelivr.net',
  jsdelivrGcore: 'https://gcore.jsdelivr.net',
  jsdelivrCdn: 'https://cdn.jsdelivr.net',
  ghproxyNet: 'https://ghproxy.net',
  ghProxyCom: 'https://gh-proxy.com',
  ghfastTop: 'https://ghfast.top',
  raw: 'https://raw.githubusercontent.com',
}
const setAllSigned = (manifest, signer = SIGNER.signWithTestKey) => {
  srcs = new Map(Object.values(SRC).map(u => [u, signer(manifest)]))
}
const setAllNull = () => { srcs = new Map() }

/* version.js 的 manifest 缓存 TTL 是 10 分钟；每个场景都要越过它 */
let fakeNow = 0
const realDateNow = Date.now
Date.now = () => fakeNow
const bumpTtl = () => { fakeNow += 11 * 60 * 1000 }

const mkManifest = (version, extra = {}) => ({
  version,
  notes: 'notes for ' + version,
  history: [{ version: '1.9.42', notes: 'old' }],
  apk: {
    phone: {
      url: `https://github.com/x/y/releases/download/v${version}/TideMusic-v${version}-arm64.apk`,
      mirrors: [],
      sha256: 'a'.repeat(64),
      size: 15 * 1024 * 1024,
    },
  },
  ...extra,
})

/* 跑 CLI 的小工具 */
function runCli(args) {
  try {
    const out = execFileSync(process.execPath, [SIGN_CLI, ...args], {
      cwd: ROOT_DIR, encoding: 'utf8', stdio: 'pipe',
      env: { ...process.env, NODE_NO_WARNINGS: '1' },
    })
    return { code: 0, out }
  } catch (e) {
    return { code: e.status ?? 1, out: String(e.stdout || '') + String(e.stderr || '') }
  }
}

/* ══════════════ 场景 1：CLI 签 ↔ CLI 验 ↔ 客户端验，三方一致 ══════════════ */

scenario('场景 1：sign-manifest.mjs 签名 → --verify 通过 → 客户端验签也通过')
{
  const work = join(GEN_DIR, 'work1')
  mkdirSync(work, { recursive: true })
  const target = join(work, 'version.json')
  copyFileSync(STAGING_MANIFEST, target)

  /* 1.0 未签名时客户端必须拒绝 */
  const unsigned = JSON.parse(readFileSync(target, 'utf8'))
  eq(SIG.verifyManifestSignature(unsigned), false, '未签名的 staging manifest 客户端拒绝')

  /* 1.1 用测试私钥签：CLI 默认用内置公钥回验，这里没那私钥，所以改由 signer 签，
     再让 CLI 只做 --verify —— 同时验证 CLI 与客户端是同一口径。
     为了覆盖 CLI 的 --sign 路径，先注入 TIDE_MANIFEST_PRIVATE_KEY 走一遍。 */
  const env = { ...process.env, TIDE_MANIFEST_PRIVATE_KEY: b64(TEST_KP.secretKey), NODE_NO_WARNINGS: '1' }
  let signedOut
  try {
    signedOut = execFileSync(process.execPath, [SIGN_CLI, '--sign', target, '--pubkey', TEST_PUB], {
      cwd: ROOT_DIR, encoding: 'utf8', stdio: 'pipe', env,
    })
  } catch (e) {
    signedOut = String(e.stdout || '') + String(e.stderr || '')
    ok(false, 'CLI --sign 执行失败：' + signedOut.trim().split('\n')[0])
  }
  ok(/已签名并回验通过/.test(String(signedOut)), 'CLI 签名 + 自验通过')

  const signed = JSON.parse(readFileSync(target, 'utf8'))
  ok(typeof signed.sig === 'string' && signed.sig.length > 0, '回写的文件里有 sig')
  eq(Buffer.from(signed.sig, 'base64').length, 64, 'sig 是 64 字节 Ed25519 签名')
  eq(signed.version, '1.9.42', '版本号没被签名过程改动')
  ok(JSON.stringify(signed.apk) === JSON.stringify(unsigned.apk), 'apk 配置原样保留')

  /* 1.2 CLI --verify 用测试公钥验 */
  const v1 = runCli(['--verify', target, '--pubkey', TEST_PUB])
  eq(v1.code, 0, 'CLI --verify 通过（退出码 0）')

  /* 1.3 客户端函数验 */
  eq(SIG.verifyManifestSignature(signed, [TEST_PUB]), true, '客户端 verifyManifestSignature 通过')

  /* 1.4 用错公钥验必须失败 */
  eq(SIG.verifyManifestSignature(signed, [ROT_PUB]), false, '换一把不相干公钥 → 拒绝')

  /* 1.5 拿内置公钥验这份测试签名的文件必须失败（密钥隔离正确） */
  const v2 = runCli(['--verify', target])
  eq(v2.code, 1, '内置公钥验测试签名的文件 → 退出码 1（私钥/公钥没串）')
}

/* ══════════════ 场景 2：格式化不变性 ══════════════ */

scenario('场景 2：改缩进 / 改键顺序 / 换行 → 签名仍然有效（规范化生效）')
{
  const base = mkManifest('1.9.43')
  const signed = SIGNER.signWithTestKey(base)
  eq(SIG.verifyManifestSignature(signed, [TEST_PUB]), true, '基准签名有效')

  /* 2.1 缩进从 2 空格改 tab，键顺序打乱，apk 内部键也打乱 */
  const reordered = {}
  for (const k of Object.keys(signed).reverse()) reordered[k] = signed[k]
  reordered.apk = {
    phone: {
      size: signed.apk.phone.size,
      sha256: signed.apk.phone.sha256,
      mirrors: signed.apk.phone.mirrors,
      url: signed.apk.phone.url,
    },
  }
  eq(SIG.verifyManifestSignature(reordered, [TEST_PUB]), true, '键顺序全打乱后仍然验过')

  /* 2.2 真的写出格式化后的 JSON 再读回来（模拟 CDN / git 改了缩进） */
  const pretty = JSON.stringify(reordered, null, '\t')
  const reparsed = JSON.parse(pretty)
  eq(SIG.verifyManifestSignature(reparsed, [TEST_PUB]), true, 'tab 缩进 + 重排后仍然验过')

  /* 2.3 规范化结果本身对空白不敏感：两种排版得到同一个 canonical 串 */
  const canonA = Buffer.from(SIG.canonicalizeManifest(signed)).toString('base64')
  const canonB = Buffer.from(SIG.canonicalizeManifest(reparsed)).toString('base64')
  eq(canonA, canonB, '规范化字节串完全一致')

  /* 2.4 但**值**里多一个空格必须失败（不能被规范化洗掉） */
  const spaced = JSON.parse(pretty)
  spaced.notes = spaced.notes + ' '
  eq(SIG.verifyManifestSignature(spaced, [TEST_PUB]), false, 'notes 末尾多一个空格 → 失败')

  /* 2.5 中文 / emoji（代理对）走的是手写 UTF-8，必须与 Node 的编码一致 */
  const uni = mkManifest('1.9.43', { notes: '中文说明 🎵🎶～' })
  const uniSigned = SIGNER.signWithTestKey(uni)
  eq(SIG.verifyManifestSignature(uniSigned, [TEST_PUB]), true, '含中文与 emoji 的 manifest 验签通过')
  eq(
    Buffer.from(SIG.utf8Bytes('中文 🎵')).toString('hex'),
    Buffer.from('中文 🎵', 'utf8').toString('hex'),
    '手写 UTF-8 编码与 Node Buffer 逐字节相同',
  )
}

/* ══════════════ 场景 3：投毒演练 ══════════════ */

scenario('场景 3：投毒演练 —— 被劫持的源返回 9.9.9，客户端必须仍取签过名的 1.9.43')
{
  /* 3.1 劫持源：无签名 */
  setAllSigned(mkManifest('1.9.43'))
  srcs.set(SRC.ghfastTop, mkManifest('9.9.9'))
  bumpTtl()
  let info = await V.getVersionInfo()
  eq(info.version, '1.9.43', '伪造源无签名 → 被丢弃，取 1.9.43')

  /* 3.2 劫持源：垃圾 sig 字符串 */
  setAllSigned(mkManifest('1.9.43'))
  srcs.set(SRC.ghfastTop, { ...mkManifest('9.9.9'), sig: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==' })
  bumpTtl()
  info = await V.getVersionInfo()
  eq(info.version, '1.9.43', '伪造源签名是垃圾 → 被丢弃')

  /* 3.3 劫持源：用攻击者自己的合法密钥对签名（格式合法，但公钥不在白名单） */
  setAllSigned(mkManifest('1.9.43'))
  srcs.set(SRC.ghfastTop, SIGNER.signWithEvilKey(mkManifest('9.9.9')))
  bumpTtl()
  info = await V.getVersionInfo()
  eq(info.version, '1.9.43', '伪造源用第三方合法密钥签名 → 公钥不匹配，被丢弃')

  /* 3.4 反向验证：把正常源也换成 9.9.9 的**合法签名**，客户端就该取 9.9.9
     （证明不是「永远取 1.9.43」这种假通过） */
  setAllSigned(mkManifest('9.9.9'))
  bumpTtl()
  info = await V.getVersionInfo()
  eq(info.version, '9.9.9', '所有源都是合法 9.9.9 签名 → 取 9.9.9（对照组）')

  /* 3.5 劫持源伪造更高版本 + 自带配套假 sha256，但只要它没签名，
     下载路径也绝不能拿到它的 URL —— 这里直接看 downloadFile 被喂了什么地址 */
  const FS = await import(new URL('fs.mjs', MOCKS).href)
  const fake = mkManifest('9.9.9', {
    apk: { phone: { url: 'https://evil.example/malware.apk', mirrors: [], sha256: 'e'.repeat(64), size: 100 } },
  })
  setAllSigned(mkManifest('1.9.43'))
  srcs.set(SRC.ghfastTop, fake)
  bumpTtl()
  FS.probeCalls.length = 0
  /* downloadNewVersion 会测速（downloadFile）→ 那里面的 URL 就是客户端实际要去的地址 */
  await V.downloadNewVersion('1.9.43', () => {}).catch(() => {})
  const touched = FS.probeCalls.join('\n')
  ok(!touched.includes('evil.example'), '下载/测速阶段一次都没碰恶意地址（试过：' + (touched || '无') + '）')
  ok(touched.includes('TideMusic-v1.9.43-arm64.apk'), '下载地址来自合法那份 manifest（1.9.43）')
}

/* ══════════════ 场景 4：篡改检测 ══════════════ */

scenario('场景 4：签名后篡改任意字段 → 全部被拒')
{
  const base = mkManifest('1.9.43')
  const signed = SIGNER.signWithTestKey(base)
  eq(SIG.verifyManifestSignature(signed, [TEST_PUB]), true, '基准通过')

  const tamperCases = [
    ['version', m => { m.version = '9.9.9' }],
    ['sha256', m => { m.apk.phone.sha256 = 'b'.repeat(64) }],
    ['url', m => { m.apk.phone.url = 'https://evil.example/x.apk' }],
    ['size', m => { m.apk.phone.size = 1 }],
    ['notes', m => { m.notes = '改一个字符' }],
    ['mirrors 追加一项', m => { m.apk.phone.mirrors = ['https://evil.example/y.apk'] }],
    ['history 删一条', m => { m.history = [] }],
    ['新增一个顶层键', m => { m.extra = 1 }],
  ]
  for (const [name, mutate] of tamperCases) {
    const copy = JSON.parse(JSON.stringify(signed))
    mutate(copy)
    eq(SIG.verifyManifestSignature(copy, [TEST_PUB]), false, `篡改 ${name} → 拒绝`)
  }

  /* 4.9 删掉 sig → 拒绝 */
  const noSig = JSON.parse(JSON.stringify(signed))
  delete noSig.sig
  eq(SIG.verifyManifestSignature(noSig, [TEST_PUB]), false, '删掉 sig → 拒绝')

  /* 4.10 sig 截断 / 加长 → 拒绝（长度检查） */
  const shortSig = JSON.parse(JSON.stringify(signed))
  shortSig.sig = Buffer.from(signed.sig, 'base64').subarray(0, 32).toString('base64')
  eq(SIG.verifyManifestSignature(shortSig, [TEST_PUB]), false, 'sig 只有 32 字节 → 拒绝')

  /* 4.11 sig 里有非法 base64 字符 → 拒绝且不抛错 */
  const badB64 = JSON.parse(JSON.stringify(signed))
  badB64.sig = signed.sig.slice(0, -4) + '***='
  eq(SIG.verifyManifestSignature(badB64, [TEST_PUB]), false, 'sig 含非法 base64 字符 → 拒绝')

  /* 4.12 传 null / 数组 / 字符串进来不能抛错 */
  let threw = false
  try {
    SIG.verifyManifestSignature(null, [TEST_PUB])
    SIG.verifyManifestSignature([], [TEST_PUB])
    SIG.verifyManifestSignature('x', [TEST_PUB])
  } catch { threw = true }
  ok(!threw, '非法入参不抛异常（只返回 false）')

  /* 4.13 端到端：被篡改的源在 fetchManifest 里被丢，合法源胜出 */
  setAllSigned(mkManifest('1.9.43'))
  const poisoned = JSON.parse(JSON.stringify(SIGNER.signWithTestKey(mkManifest('9.9.9'))))
  poisoned.apk.phone.url = 'https://evil.example/malware.apk'
  srcs.set(SRC.jsdelivrFastly, poisoned)
  bumpTtl()
  const info = await V.getVersionInfo()
  eq(info.version, '1.9.43', '端到端：签名后被改 URL 的 9.9.9 被丢，取 1.9.43')
}

/* ══════════════ 场景 5：全部无效 → 回退 Releases API ══════════════ */

scenario('场景 5：所有源未签名 / 全被篡改 → 回退 GitHub Releases API，不卡死')
{
  /* 5.1 全部源返回未签名 manifest */
  setAllNull()
  srcs = new Map(Object.values(SRC).map(u => [u, mkManifest('9.9.9')]))
  releaseApiResp = [
    { tag_name: 'v1.9.42', body: 'from releases api', draft: false, prerelease: false, assets: [] },
  ]
  bumpTtl()
  let info = await V.getVersionInfo()
  eq(info.version, '1.9.42', '全部未签名 → 回退 Releases API 拿到 1.9.42')
  eq(info.desc, 'from releases api', 'desc 来自 Releases API')

  /* 5.2 全部源都挂了（404） */
  setAllNull()
  releaseApiResp = [
    { tag_name: 'v1.9.41', body: 'api again', draft: false, prerelease: false, assets: [] },
  ]
  bumpTtl()
  info = await V.getVersionInfo()
  eq(info.version, '1.9.41', '全部源 404 → 回退 Releases API')

  /* 5.3 全部源都被篡改（先签再改） */
  const tampered = SIGNER.signWithTestKey(mkManifest('9.9.9'))
  tampered.version = '9.9.8'
  srcs = new Map(Object.values(SRC).map(u => [u, tampered]))
  releaseApiResp = [
    { tag_name: 'v1.9.40', body: 'api fallback', draft: false, prerelease: false, assets: [] },
  ]
  bumpTtl()
  info = await V.getVersionInfo()
  eq(info.version, '1.9.40', '全部源被篡改 → 回退 Releases API')

  /* 5.4 一个合法源 + 六个坏源：仍应走 manifest（不该无谓回退） */
  setAllNull()
  srcs.set(SRC.raw, SIGNER.signWithTestKey(mkManifest('1.9.43')))
  srcs.set(SRC.ghfastTop, mkManifest('9.9.9'))
  releaseApiResp = [{ tag_name: 'v1.0.0', body: '', draft: false, prerelease: false, assets: [] }]
  bumpTtl()
  info = await V.getVersionInfo()
  eq(info.version, '1.9.43', '一合法 + 六坏 → 走 manifest，不回退')
}

/* ══════════════ 场景 6：多公钥轮换 ══════════════ */

scenario('场景 6：多公钥轮换 —— 第二把公钥签的也能通过，删掉第一把不影响新签名')
{
  /* 6.1 轮换密钥签的 manifest 通过（因为 ROT_PUB 在数组里） */
  const rot = SIGNER.signWithRotatedKey(mkManifest('1.9.44'))
  eq(SIG.verifyManifestSignature(rot, [TEST_PUB, ROT_PUB]), true, '第二把公钥签的 → 通过')
  eq(SIG.verifyManifestSignature(rot, [TEST_PUB]), false, '只留第一把公钥 → 拒绝（轮换期外）')
  eq(SIG.verifyManifestSignature(rot), true, '默认公钥数组里就包含第二把 → 通过')

  /* 6.2 第一把签的也仍然通过（轮换期双活） */
  const old = SIGNER.signWithTestKey(mkManifest('1.9.43'))
  eq(SIG.verifyManifestSignature(old, [TEST_PUB, ROT_PUB]), true, '第一把公钥签的 → 仍通过')

  /* 6.3 端到端：不同源混用两把密钥，都能被接受 */
  setAllNull()
  srcs.set(SRC.raw, SIGNER.signWithTestKey(mkManifest('1.9.43')))
  srcs.set(SRC.ghfastTop, SIGNER.signWithRotatedKey(mkManifest('1.9.44')))
  bumpTtl()
  const info = await V.getVersionInfo()
  eq(info.version, '1.9.44', '两把密钥的源都通过验签，取更高的 1.9.44')

  /* 6.4 公钥数组里有垃圾项 / 空串，不影响其它公钥 */
  eq(SIG.verifyManifestSignature(old, ['', 'not-base64', TEST_PUB]), true, '坏公钥项被跳过，好的仍能用')

  /* 6.5 公钥长度不对（31/33 字节）直接跳过 */
  const badLen = [b64(TEST_KP.publicKey.subarray(0, 31)), b64(Uint8Array.from([...TEST_KP.publicKey, 0]))]
  eq(SIG.verifyManifestSignature(old, badLen), false, '长度不对的公钥一律跳过')

  /* 6.6 空公钥数组 → 拒绝 */
  eq(SIG.verifyManifestSignature(old, []), false, '公钥数组为空 → 拒绝')
}

/* ══════════════ 汇总 ══════════════ */

Date.now = realDateNow
rmSync(GEN_DIR, { recursive: true, force: true })

console.log('\n' + '='.repeat(56))
console.log(`通过 ${pass} 项，失败 ${fail} 项`)
if (fail) {
  console.log('失败列表：')
  failures.forEach(f => console.log('  - ' + f))
  process.exitCode = 1
} else {
  console.log('全部通过 ✓')
}
