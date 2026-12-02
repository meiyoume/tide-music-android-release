/**
 * 第 5 步「构建防呆 / UI 同步 / APK 门禁 / 清单签名」回归测试
 *
 * 覆盖 6 个场景：
 *   1. sync-ui-assets：清残留、排除测试文件、业务文件哈希一致、--dry-run 不写盘
 *   2. verify-release-apk 正向：合法模拟 APK 全绿，size/sha256 精确
 *   3. 反面 A：bundle 里还是旧版本号（模拟 1.9.41 事故）→ 非 0 退出
 *   4. 反面 B：assets/tide 混入测试脚本 / 缺文件 / 哈希不一致 → 非 0 退出
 *   5. prepare-manifest 端到端：history 滚动 + 自动签名 + 客户端验签通过
 *   6. build.gradle 不变量：versionName 来自 package.json、bundle inputs 齐全
 *
 * APK 用**纯 Node 动态拼 ZIP**（store 方式，不压缩）：不依赖 adm-zip / unzip 命令，
 * 生成物落在系统 TEMP，不污染 tsc（工程开着 allowJs，会扫 tools/ 下的 .mjs）。
 *
 * 跑法：node tools/_release-gate.test.mjs
 */
import {
  cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '..')
const UI_SRC = process.env.TIDE_UI_SRC || 'C:/Users/meiyou/.zcode/workspace/default/music-ui-mobile'
const WORK = join(tmpdir(), 'tide-release-gate-test')

let pass = 0
let fail = 0
const failures = []
const ok = (c, m) => { if (c) pass++; else { fail++; failures.push(m); console.log('   ✗ ' + m) } }
const eq = (a, b, m) => ok(a === b, `${m} (期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)})`)
const scenario = t => console.log('\n▶ ' + t)

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex')

rmSync(WORK, { recursive: true, force: true })
mkdirSync(WORK, { recursive: true })

/* ══════════════ ZIP 构造（纯 Node，store 方式） ══════════════ */

const crc32Table = (() => {
  const t = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let c = i
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    t[i] = c >>> 0
  }
  return t
})()

function crc32(buf) {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) c = crc32Table[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

/** files: [{ name, data: Buffer }] → ZIP Buffer */
function buildZip(files) {
  const locals = []
  const centrals = []
  let offset = 0

  for (const f of files) {
    const nameBuf = Buffer.from(f.name, 'utf8')
    const data = f.data
    const crc = crc32(data)

    const local = Buffer.alloc(30 + nameBuf.length)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)         // version needed
    local.writeUInt16LE(0, 6)          // flags
    local.writeUInt16LE(0, 8)          // method = store
    local.writeUInt16LE(0, 10)         // time
    local.writeUInt16LE(0x21, 12)      // date (1980-01-01)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(data.length, 18)
    local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(nameBuf.length, 26)
    local.writeUInt16LE(0, 28)
    nameBuf.copy(local, 30)

    const central = Buffer.alloc(46 + nameBuf.length)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)       // version made by
    central.writeUInt16LE(20, 6)       // version needed
    central.writeUInt16LE(0, 8)        // flags
    central.writeUInt16LE(0, 10)       // method
    central.writeUInt16LE(0, 12)
    central.writeUInt16LE(0x21, 14)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(data.length, 20)
    central.writeUInt32LE(data.length, 24)
    central.writeUInt16LE(nameBuf.length, 28)
    central.writeUInt16LE(0, 30)       // extra len
    central.writeUInt16LE(0, 32)       // comment len
    central.writeUInt16LE(0, 34)       // disk start
    central.writeUInt16LE(0, 36)       // internal attrs
    central.writeUInt32LE(0, 38)       // external attrs
    central.writeUInt32LE(offset, 42)  // local header offset
    nameBuf.copy(central, 46)

    locals.push(local, data)
    centrals.push(central)
    offset += local.length + data.length
  }

  const cd = Buffer.concat(centrals)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(0, 4)
  eocd.writeUInt16LE(0, 6)
  eocd.writeUInt16LE(files.length, 8)
  eocd.writeUInt16LE(files.length, 10)
  eocd.writeUInt32LE(cd.length, 12)
  eocd.writeUInt32LE(offset, 16)
  eocd.writeUInt16LE(0, 20)

  return Buffer.concat([...locals, cd, eocd])
}

/** 造一个「看起来像 Hermes」的假 bundle：HBC magic + 明文版本号/字符串表 */
function makeBundle(version, extraText = '') {
  const magic = Buffer.from([0xc6, 0x1f, 0xbc, 0x03])
  const strings = Buffer.from(
    `\u0000process.versions.app\u0000${version}\u0000TideMusic\u0000auth/init\u0000home\u0000${extraText}`,
    'utf8',
  )
  return Buffer.concat([magic, Buffer.alloc(64), strings])
}

/** 造一个模拟 APK */
async function makeApk(apkPath, { version, uiOverrides = {}, extraTideFiles = {}, omitUi = [], bundleText = '' }) {
  const { buildExpectedAssets } = await import('./_ui-assets-lib.mjs')
  const expected = await buildExpectedAssets(UI_SRC)
  const files = [
    { name: 'AndroidManifest.xml', data: Buffer.from('<manifest/>') },
    { name: 'classes.dex', data: Buffer.from('dex\n035\0') },
    { name: 'assets/index.android.bundle', data: makeBundle(version, bundleText) },
    { name: 'lib/arm64-v8a/libreactnativejni.so', data: Buffer.from('ELF') },
  ]
  for (const [name, info] of expected) {
    if (omitUi.includes(name)) continue
    const data = uiOverrides[name] ?? info.bytes
    files.push({ name: 'assets/tide/' + name, data })
  }
  for (const [rel, data] of Object.entries(extraTideFiles)) {
    files.push({ name: 'assets/tide/' + rel, data: Buffer.from(data) })
  }
  mkdirSync(dirname(apkPath), { recursive: true })
  writeFileSync(apkPath, buildZip(files))
  return { files, expected }
}

function runNode(script, args, opts = {}) {
  try {
    const out = execFileSync(process.execPath, [script, ...args], {
      cwd: ROOT, encoding: 'utf8', stdio: 'pipe',
      env: { ...process.env, FORCE_COLOR: '0', NO_COLOR: '1', ...(opts.env || {}) },
    })
    return { code: 0, out }
  } catch (e) {
    return { code: e.status ?? 1, out: String(e.stdout || '') + String(e.stderr || '') }
  }
}

/* ══════════════ 场景 1：sync-ui-assets ══════════════ */

scenario('场景 1：sync-ui-assets —— 清残留 / 排除测试文件 / 哈希一致 / dry-run 不写盘')
{
  const { syncUiAssets, DEFAULT_DEST } = await import('./sync-ui-assets.mjs') // eslint-disable-line
  const dest = join(WORK, 'assets-tide')

  /* 1.1 先往目标目录塞脏东西：旧残留 + 测试脚本 */
  mkdirSync(dest, { recursive: true })
  writeFileSync(join(dest, 'stale-old.js'), 'console.log("leftover from v1.9.0")')
  writeFileSync(join(dest, '_seek-logic.test.mjs'), '// should never ship')
  writeFileSync(join(dest, 'app.js.bak'), 'backup')

  /* 1.2 dry-run：不许写盘、但必须报出残留 */
  const dry = await syncUiAssets({ dest, dryRun: true, quiet: true })
  eq(dry.removed, 3, 'dry-run 识别出 3 个残留文件')
  ok(existsSync(join(dest, 'stale-old.js')), 'dry-run 没有真的删文件')
  ok(existsSync(join(dest, '_seek-logic.test.mjs')), 'dry-run 没有动测试脚本')

  /* 1.3 真同步 */
  const res = await syncUiAssets({ dest, quiet: true })
  eq(res.written, 5, '同步了 5 个业务文件')
  eq(res.removed, 3, '清理了 3 个残留')
  ok(!existsSync(join(dest, 'stale-old.js')), '残留旧文件已被删除')
  ok(!existsSync(join(dest, '_seek-logic.test.mjs')), '测试脚本没有被拷进来，旧的那个也被清了')
  ok(!existsSync(join(dest, 'app.js.bak')), '.bak 也被清掉')

  /* 1.4 目录里只剩 5 个业务文件 */
  const names = readdirSync(dest).sort()
  eq(names.join(','), 'api.js,app.js,index.html,sfx.js,styles.css', '目标目录只剩白名单里的 5 个文件')

  /* 1.5 字节与期望完全一致 */
  const { buildExpectedAssets } = await import('./_ui-assets-lib.mjs')
  const want = await buildExpectedAssets(UI_SRC)
  let allMatch = true
  for (const [name, info] of want) {
    if (sha256(readFileSync(join(dest, name))) !== info.sha256) allMatch = false
  }
  ok(allMatch, '5 个文件的 sha256 与期望字节 100% 一致')

  /* 1.6 源码目录里确实有测试文件（证明排除规则不是空转） */
  ok(existsSync(join(UI_SRC, '_seek-logic.test.mjs')), '源码目录里确实有 _seek-logic.test.mjs（排除规则有的可排）')
  ok(existsSync(join(UI_SRC, '_ui-smoke.test.mjs')), '源码目录里确实有 _ui-smoke.test.mjs')

  /* 1.7 幂等：再跑一次，0 残留 0 变化 */
  const again = await syncUiAssets({ dest, quiet: true })
  eq(again.removed, 0, '第二次同步没有残留要清（幂等）')
  eq(again.written, 5, '第二次仍写 5 个文件')

  /* 顺便确认默认目标目录常量指向真仓库路径（不是随便一个 tmp） */
  ok(DEFAULT_DEST.replace(/\\/g, '/').endsWith('/android/app/src/main/assets/tide'), '默认目标目录指向 android/app/src/main/assets/tide')
}

/* ══════════════ 场景 2：verify-release-apk 正向 ══════════════ */

const PKG_VERSION = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version

scenario(`场景 2：verify-release-apk 正向 —— 合法模拟 APK 全绿（版本 ${PKG_VERSION}）`)
{
  const apk = join(WORK, 'good.apk')
  await makeApk(apk, { version: PKG_VERSION })

  /* 2.1 模块级调用 */
  const { verifyReleaseApk } = await import('./verify-release-apk.mjs')
  const r = await verifyReleaseApk(apk, { expectVersion: PKG_VERSION, form: 'phone' })
  ok(r.ok, '模块级体检通过' + (r.ok ? '' : '：' + r.errors.join(' / ')))
  eq(r.info.size, statSync(apk).size, 'size 与实际文件字节数一致')
  eq(r.info.sha256, sha256(readFileSync(apk)), 'sha256 与本地计算一致')
  eq(r.gates.bundle.detail.format, 'hermes', 'Hermes magic 被正确识别（大端 c61fbc03）')
  eq(r.gates.ui.detail.rows.filter(x => x.status === 'ok').length, 5, '5 个 UI 文件全部一致')
  eq(r.gates.ui.detail.rows.filter(x => x.status !== 'ok').length, 0, '没有缺失/多余/不符')

  /* 2.2 CLI 正向：退出码 0，且打印可粘的 size/sha256 片段 */
  const cli = runNode(join(ROOT, 'tools', 'verify-release-apk.mjs'), [apk, '--expect-version', PKG_VERSION])
  eq(cli.code, 0, 'CLI 退出码 0')
  ok(/体检通过/.test(cli.out), 'CLI 打印「体检通过」')
  const frag = /\{\s*"size":\s*(\d+),\s*"sha256":\s*"([0-9a-f]{64})"\s*\}/.exec(cli.out)
  ok(!!frag, 'CLI 输出了可直接写进 version.json 的片段')
  if (frag) {
    eq(Number(frag[1]), statSync(apk).size, '片段里的 size 精确')
    eq(frag[2], sha256(readFileSync(apk)), '片段里的 sha256 精确')
  }

  /* 2.3 --json 输出可被机器解析 */
  const j = runNode(join(ROOT, 'tools', 'verify-release-apk.mjs'), [apk, '--expect-version', PKG_VERSION, '--json'])
  eq(j.code, 0, '--json 模式退出码 0')
  let parsed = null
  try { parsed = JSON.parse(j.out) } catch { /* 下面报 */ }
  ok(!!parsed && parsed.ok === true, '--json 输出是合法 JSON 且 ok=true')
}

/* ══════════════ 场景 3：反面 A —— bundle 旧版本号 ══════════════ */

scenario('场景 3：反面 A —— bundle 里还是旧版本号（1.9.41 事故重演）→ 门禁拦截')
{
  const apk = join(WORK, 'stale-bundle.apk')
  /* 外壳说新版本，bundle 里写的是旧版本 —— 正是那个事故的形状 */
  await makeApk(apk, { version: '1.9.39' })

  const { verifyReleaseApk } = await import('./verify-release-apk.mjs')
  const r = await verifyReleaseApk(apk, { expectVersion: '1.9.43', form: 'phone' })
  ok(!r.ok, '门禁判定不通过')
  const joined = r.errors.join(' | ')
  ok(/bundle 里找不到版本号 "1\.9\.43"/.test(joined), '错误信息精确点名 bundle 版本号')
  ok(/1\.9\.39/.test(r.gates.bundle.detail.versionsInBundle.join(',')), '失败报告里能看到 bundle 内心是 1.9.39')

  const cli = runNode(join(ROOT, 'tools', 'verify-release-apk.mjs'), [apk, '--expect-version', '1.9.43'])
  ok(cli.code !== 0, `CLI 退出码非 0（实际 ${cli.code}）`)

  /* 3.3 反向：把它当成 1.9.39 来验，bundle 门禁就该放行（证明判据不是恒失败） */
  const r39 = await verifyReleaseApk(apk, { expectVersion: '1.9.39', form: 'phone' })
  ok(!r39.errors.some(e => e.includes('bundle 里找不到版本号')), '把期望改成 1.9.39 后 bundle 门禁放行（判据有效）')
}

/* ══════════════ 场景 4：反面 B —— UI 资产不一致 ══════════════ */

scenario('场景 4：反面 B —— 混入测试脚本 / 缺文件 / 哈希不一致 → 门禁拦截')
{
  const { verifyReleaseApk } = await import('./verify-release-apk.mjs')

  /* 4.1 混入测试脚本 */
  const apk1 = join(WORK, 'extra-test.apk')
  await makeApk(apk1, {
    version: PKG_VERSION,
    extraTideFiles: { '_seek-logic.test.mjs': '// oops, shipped a test' },
  })
  const r1 = await verifyReleaseApk(apk1, { expectVersion: PKG_VERSION, form: 'phone' })
  ok(!r1.ok, '混入测试脚本 → 不通过')
  ok(r1.errors.some(e => /_seek-logic\.test\.mjs 是测试脚本/.test(e)), '错误信息点名「是测试脚本，绝不能进 APK」')

  /* 4.2 混入普通残留（不是测试文件，但源码里已不存在） */
  const apk2 = join(WORK, 'extra-stale.apk')
  await makeApk(apk2, {
    version: PKG_VERSION,
    extraTideFiles: { 'old-feature.js': 'console.log(1)' },
  })
  const r2 = await verifyReleaseApk(apk2, { expectVersion: PKG_VERSION, form: 'phone' })
  ok(!r2.ok, '多出残留文件 → 不通过')
  ok(r2.errors.some(e => /old-feature\.js 是多余文件/.test(e)), '错误信息点名为「多余文件（源码里已不存在）」')

  /* 4.3 缺一个文件 */
  const apk3 = join(WORK, 'missing.apk')
  await makeApk(apk3, { version: PKG_VERSION, omitUi: ['sfx.js'] })
  const r3 = await verifyReleaseApk(apk3, { expectVersion: PKG_VERSION, form: 'phone' })
  ok(!r3.ok, '缺文件 → 不通过')
  ok(r3.errors.some(e => /assets\/tide\/sfx\.js 在 APK 里缺失/.test(e)), '错误信息点名缺失的文件')

  /* 4.4 某个 JS 哈希不一致（模拟「改了界面忘了同步就打包」） */
  const apk4 = join(WORK, 'hash.apk')
  await makeApk(apk4, {
    version: PKG_VERSION,
    uiOverrides: { 'app.js': Buffer.from('// one byte different\n' + 'x'.repeat(100)) },
  })
  const r4 = await verifyReleaseApk(apk4, { expectVersion: PKG_VERSION, form: 'phone' })
  ok(!r4.ok, '哈希不一致 → 不通过')
  ok(r4.errors.some(e => /assets\/tide\/app\.js 内容与源码不一致/.test(e)), '错误信息点名 app.js 内容不一致')

  /* 4.5 四个反例的 CLI 退出码都非 0 */
  for (const [label, p] of [['测试脚本', apk1], ['残留', apk2], ['缺文件', apk3], ['哈希', apk4]]) {
    const c = runNode(join(ROOT, 'tools', 'verify-release-apk.mjs'), [p, '--expect-version', PKG_VERSION])
    ok(c.code !== 0, `${label}反例 CLI 退出码非 0（实际 ${c.code}）`)
  }
}

/* ══════════════ 场景 5：prepare-manifest 端到端 ══════════════ */

scenario('场景 5：prepare-manifest 端到端 —— history 滚动 + 自动签名 + 客户端验签')
{
  const { buildManifest, signManifestObject } = await import('./prepare-manifest.mjs')
  const nacl = (await import('tweetnacl')).default

  /* 5.1 造两把测试密钥（内置私钥不在仓库，测试签不了真包） */
  const kp = nacl.sign.keyPair()
  const pub = Buffer.from(kp.publicKey).toString('base64')
  const secret = Buffer.from(kp.secretKey).toString('base64')

  /* 5.2 用真实的旧 manifest 当模板 */
  const base = JSON.parse(readFileSync(join(ROOT, 'build-staging', 'version-1.9.42.json'), 'utf8'))
  eq(base.version, '1.9.42', '模板 manifest 是 1.9.42')

  /* 5.3 造两个合法模拟 APK（手机 + 平板） */
  const phone = join(WORK, 'p.apk')
  const tablet = join(WORK, 'pad.apk')
  await makeApk(phone, { version: '1.9.43' })
  await makeApk(tablet, { version: '1.9.43' })
  const pSize = statSync(phone).size
  const pSha = sha256(readFileSync(phone))
  const tSize = statSync(tablet).size
  const tSha = sha256(readFileSync(tablet))

  /* 5.4 组装 */
  const m = buildManifest({
    base,
    version: '1.9.43',
    notes: '## 1.9.43\n\n- 构建防呆\n- APK 体检门禁',
    phone: { size: pSize, sha256: pSha },
    tablet: { size: tSize, sha256: tSha },
  })

  eq(m.version, '1.9.43', '新 manifest 版本号正确')
  eq(m.apk.phone.size, pSize, 'phone size 回填正确')
  eq(m.apk.phone.sha256, pSha, 'phone sha256 回填正确')
  eq(m.apk.tablet.size, tSize, 'tablet size 回填正确')
  ok(m.apk.phone.url.includes('/v1.9.43/'), 'phone url 里的版本号已换成 1.9.43')
  ok(m.apk.tablet.url.includes('TideMusic-Pad-v1.9.43-arm64.apk'), 'tablet url 指到平板产物名')
  eq(m.apk.phone.mirrors.length, 3, 'phone 有 3 个 ghproxy 镜像')
  ok(m.apk.phone.mirrors.every(u => u.includes('/v1.9.43/')), '所有 mirror 的版本号都跟着换（不残留上一版）')

  /* 5.5 history 滚动：1.9.42 进头部，原有历史保留，总数不超过 5 */
  eq(m.history[0].version, '1.9.42', 'history[0] 是上一版 1.9.42')
  ok(String(m.history[0].notes).length > 0, '上一版的 notes 被带进 history')
  ok(m.history.length <= 5, `history 条数 ${m.history.length} ≤ 5`)
  ok(!m.history.some(h => h.version === '1.9.43'), 'history 里没有重复的当前版本')

  /* 5.6 签名 + 客户端验签（用测试公钥表） */
  const signed = await signManifestObject(m, secret, [pub])
  ok(typeof signed.sig === 'string', '产生了 sig')
  eq(Buffer.from(signed.sig, 'base64').length, 64, 'sig 是 64 字节 Ed25519')

  const { verifyManifestSignature } = await import('../src/utils/manifestSig.js')
  eq(verifyManifestSignature(signed, [pub]), true, '客户端 verifyManifestSignature 通过')
  eq(verifyManifestSignature(signed, [Buffer.from(nacl.sign.keyPair().publicKey).toString('base64')]), false,
    '换一把不相干公钥 → 拒绝')

  /* 5.7 篡改任一字段后必须验不过 */
  const tampered = JSON.parse(JSON.stringify(signed))
  tampered.apk.phone.sha256 = 'f'.repeat(64)
  eq(verifyManifestSignature(tampered, [pub]), false, '篡改 sha256 → 验签失败')

  /* 5.8 私钥不在公钥表里时，签完自验必须失败（防止「私钥/公钥不是一对」流出去） */
  let threw = false
  try {
    await signManifestObject(m, secret, [Buffer.from(nacl.sign.keyPair().publicKey).toString('base64')])
  } catch { threw = true }
  ok(threw, '公钥表不含该私钥 → 签名阶段就抛错中止')

  /* 5.9 只给 phone 的形态也能用（单端发版） */
  const m2 = buildManifest({ base: {}, version: '1.9.43', notes: 'x', phone: { size: 1, sha256: 'a'.repeat(64) } })
  eq(Object.keys(m2.apk).join(','), 'phone', '只给 phone 时 apk 里只有 phone')
  eq(m2.history.length, 0, 'base 为空时 history 为空（不会凭空造一条）')

  /* 5.10 端到端：CLI 真的能对一个「合法模拟 APK」跑通并写出签名文件 */
  const outJson = join(WORK, 'version-1.9.43.json')
  const cli = runNode(join(ROOT, 'tools', 'prepare-manifest.mjs'), [
    '--phone', phone,
    '--version', '1.9.43',
    '--base', join(ROOT, 'build-staging', 'version-1.9.42.json'),
    '--notes', 'CLI 端到端',
    '--out', outJson,
  ], { env: { TIDE_MANIFEST_PRIVATE_KEY: secret } })

  /* CLI 用内置公钥回验 —— 测试密钥不在里面，所以这里**应该**非 0 退出。
     这恰好证明「私钥/公钥不配对就绝不出产物」这条硬约束在 CLI 层也成立。 */
  ok(cli.code !== 0, `CLI 用不在白名单的私钥 → 非 0 退出（实际 ${cli.code}）`)
  ok(/自验失败|公钥不在|公钥表/.test(cli.out), 'CLI 明确报出「自验失败 / 公钥不在白名单」')
  ok(!existsSync(outJson), '失败时**没有**写出半成品 manifest')

  /* 5.11 正向对照：把 CLI 的签名公钥换成测试公钥（通过环境变量注入不现实，
     这里改走模块级流程）—— 证明同一批参数在密钥配对时**能**写出文件。
     buildManifest + signManifestObject 已经把这条链走通了（见 5.4–5.6），
     所以这里只额外确认「CLI 在体检失败时同样不落盘」这一条反面。 */
  const badCli = runNode(join(ROOT, 'tools', 'prepare-manifest.mjs'), [
    '--phone', join(WORK, 'stale-bundle.apk'),
    '--version', '1.9.43',
    '--base', join(ROOT, 'build-staging', 'version-1.9.42.json'),
    '--out', join(WORK, 'should-not-exist.json'),
  ], { env: { TIDE_MANIFEST_PRIVATE_KEY: secret } })
  ok(badCli.code !== 0, 'CLI 遇到不合格 APK → 非 0 退出')
  ok(!existsSync(join(WORK, 'should-not-exist.json')), '体检不过时绝不产出 manifest')
}

/* ══════════════ 场景 6：build.gradle 不变量 ══════════════ */

scenario('场景 6：build.gradle 静态不变量（版本单一事实源 + bundle inputs）')
{
  const gradle = readFileSync(join(ROOT, 'android', 'app', 'build.gradle'), 'utf8')

  /* 6.1 versionName / versionCode 都来自 package.json */
  ok(/def\s+npmPackageJson\s*=\s*getNpmPackageJson\(\)/.test(gradle), '从 package.json 解析出 npmPackageJson')
  ok(/def\s+verName\s*=\s*npmPackageJson\["version"\]/.test(gradle), 'verName 取自 package.json 的 version')
  ok(/def\s+verCode\s*=\s*npmPackageJson\["versionCode"\]/.test(gradle), 'verCode 取自 package.json 的 versionCode')
  ok(/versionName\s+verName/.test(gradle), 'defaultConfig 用 verName')
  ok(!/versionName\s+"\d+\.\d+\.\d+"/.test(gradle), '没有硬编码的 versionName 字面量（单一事实源）')

  /* 6.2 缺版本号时直接 fail，而不是编出 null 版 */
  ok(/throw new GradleException\(.*version/.test(gradle), 'version 缺/不合法时抛 GradleException')
  ok(/throw new GradleException\(.*versionCode/.test(gradle), 'versionCode 缺/不合法时抛 GradleException')

  /* 6.3 bundle inputs 覆盖了所有「会改变产物但不在默认 inputs 里」的文件 */
  for (const p of [
    '../../package.json',
    '../../package-lock.json',
    '../../babel.config.js',
    '../../metro.config.js',
    '../../src/resources/fonts/selection.json',
    '../../src/lang/zh-cn.json',
    '../../src/lang/zh-tw.json',
    '../../src/lang/en-us.json',
  ]) {
    ok(gradle.includes(`"${p}"`), `bundle inputs 包含 ${p}`)
  }

  /* 6.4 这些文件真的存在（写错路径等于没加） */
  for (const p of [
    'package-lock.json', 'babel.config.js', 'metro.config.js',
    'src/resources/fonts/selection.json',
    'src/lang/zh-cn.json', 'src/lang/zh-tw.json', 'src/lang/en-us.json',
  ]) {
    ok(existsSync(join(ROOT, p)), `${p} 实际存在（inputs 路径没写错）`)
  }

  /* 6.5 Release bundle 任务的 --reset-cache 契约被显式断言 */
  ok(/--reset-cache/.test(gradle), 'build.gradle 里显式提到 --reset-cache（契约注释/断言）')
  ok(/BundleHermesCTask/.test(gradle), '对 bundle 任务类名做了断言（插件改行为会立刻失败）')
  /* 6.5b 类名匹配必须宽松且**语法合法**：Gradle 会把任务装饰成
     BundleHermesCTask_Decorated。用 endsWith 会让每一次真打包都在配置期 fail；
     而 build.gradle 是 **Groovy 不是 JS** —— `String.includes()` 在 Groovy 里
     不存在，运行时报 "No signature of method"（两个坑都真踩过；`gradlew projects`
     一个都复现不出来，因为它不创建 bundle 任务）。 */
  ok(/t\.class\.name\.contains\('BundleHermesCTask'\)/.test(gradle),
    '类名匹配用 Groovy 的 contains（Gradle 装饰成 *_Decorated；includes 在 Groovy 里不存在）')
  ok(!/t\.class\.name\.endsWith\('BundleHermesCTask'\)/.test(gradle),
    '没有残留的 endsWith 写法（会让每次打包在配置期直接失败）')
  ok(!/t\.class\.name\.includes\(/.test(gradle),
    '没有残留的 JS 风格 includes()（Groovy String 没有这个方法）')
  /* 6.5c 整个文件里不许出现别的 JS 风格字符串方法误用 */
  ok(!/\.includes\(['"]/.test(gradle), 'build.gradle 里没有 .includes(...) 这种 Groovy 不认的写法')
  ok(/t\.inputs\.files\(bundleExtraInputs\.findAll\s*\{\s*it\.exists\(\)\s*\}\)/.test(gradle),
    'inputs 只挂存在的文件（避免 file() 对不存在路径在配置期就抛错）')

  /* 6.6 只对 createBundle*JsAndAssets 挂钩，不碰 debug */
  ok(/tasks\.matching\s*\{\s*it\.name\.startsWith\('createBundle'\)\s*&&\s*it\.name\.endsWith\('JsAndAssets'\)\s*\}/.test(gradle),
    '只匹配 createBundle*JsAndAssets 任务')

  /* 6.7 上游插件事实核对：RN 0.73 的 BundleHermesCTask 确实内置了 --reset-cache。
     这条断言把「我们依赖的外部事实」也钉住 —— 升级 RN 后如果它没了，这里会先红。 */
  const taskKt = join(ROOT, 'node_modules', '@react-native', 'gradle-plugin', 'src', 'main', 'kotlin',
    'com', 'facebook', 'react', 'tasks', 'BundleHermesCTask.kt')
  if (existsSync(taskKt)) {
    const kt = readFileSync(taskKt, 'utf8')
    ok(/add\("--reset-cache"\)/.test(kt), 'RN 插件源码确实给 bundle 命令加了 --reset-cache')
    ok(/if \(!isDebuggableVariant\)/.test(
      readFileSync(join(ROOT, 'node_modules', '@react-native', 'gradle-plugin', 'src', 'main', 'kotlin',
        'com', 'facebook', 'react', 'TaskConfiguration.kt'), 'utf8')),
      'bundle 任务只在非 debug 变体注册（debug 热开发不受影响）')
  } else {
    console.log('   (跳过：node_modules 里没有 RN gradle 插件源码)')
  }

  /* 6.8 package.json 的 versionCode 是数字（Gradle 里 versionCode 要 int） */
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
  ok(typeof pkg.versionCode === 'number', 'package.json 的 versionCode 是数字')
  ok(/^\d+\.\d+\.\d+$/.test(pkg.version), 'package.json 的 version 是 x.y.z')
}

/* ══════════════ 汇总 ══════════════ */

rmSync(WORK, { recursive: true, force: true })

console.log('\n' + '='.repeat(58))
console.log(`通过 ${pass} 项，失败 ${fail} 项`)
if (fail) {
  console.log('失败列表：')
  failures.forEach(f => console.log('  - ' + f))
  process.exitCode = 1
} else {
  console.log('全部通过 ✓')
}
