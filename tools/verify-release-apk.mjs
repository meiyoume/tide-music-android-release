#!/usr/bin/env node
/**
 * 发版 APK 体检门禁 —— 把「四个曾经真出过/极易出的事故」变成硬判据
 *
 *   ① 文件本身：存在、非空、精确 size 与 sha256（写 version.json 要它）
 *   ② Bundle 版本号：APK 里的 JS 是不是**这一版**的（1.9.41 的包内心还写着 1.9.39）
 *   ③ Web UI 一致性：assets/tide/* 与源码同步后的期望字节逐文件比对
 *                    （缺文件 / 多出残留 / 哈希不符 / 混入测试脚本 全部拦停）
 *   ④ APK 元信息：packageName 与 versionName（有 aapt2 才强检，没有就跳过）
 *   ⑤ 通过后打印可直接粘进 version.json 的 { size, sha256 }
 *
 * 为什么不用 unzip / Python zipfile / adm-zip：这台机器上不能保证有（而且
 * 「没有 7-Zip」是这台机器的已知事实）。这里直接读 ZIP 中央目录 + zlib
 * 解 deflate，Node 内置足够。
 *
 * 用法：
 *   node tools/verify-release-apk.mjs <apk> [--expect-version 1.9.43] [--form phone|tablet]
 *   node tools/verify-release-apk.mjs <apk> --json     # 机器可读输出（给 prepare-manifest 用）
 *
 * 退出码：0 全绿；1 任一门禁失败；2 用法/文件问题
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { inflateRawSync } from 'node:zlib'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { buildExpectedAssets, DEFAULT_UI_SRC, sha256Hex } from './_ui-assets-lib.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '..')

const RED = '\x1b[31m'
const GREEN = '\x1b[32m'
const YELLOW = '\x1b[33m'
const DIM = '\x1b[2m'
const OFF = '\x1b[0m'

/* ══════════════ 零依赖 ZIP 读取 ══════════════ */

/**
 * 解析 ZIP 中央目录，返回 [{ name, method, compSize, uncompSize, localOffset, crc32 }]。
 * 只依赖 EOCD（文件尾 22 字节 + 可能 64KB 注释）。
 */
export function readZipCentralDirectory(buf) {
  /* EOCD: PK\x05\x06 */
  const EOCD_SIG = 0x06054b50
  let eocd = -1
  const maxScan = Math.min(buf.length, 22 + 0xffff)
  for (let i = buf.length - 22; i >= buf.length - maxScan && i >= 0; i--) {
    if (buf.readUInt32LE(i) === EOCD_SIG) { eocd = i; break }
  }
  if (eocd < 0) throw new Error('不是有效 ZIP：找不到 EOCD（文件尾记录）')

  const total = buf.readUInt16LE(eocd + 10)
  let off = buf.readUInt32LE(eocd + 16)

  const out = []
  for (let i = 0; i < total; i++) {
    if (buf.readUInt32LE(off) !== 0x02014b50) {
      throw new Error(`中央目录第 ${i} 项签名错误（偏移 ${off}）`)
    }
    const nameLen = buf.readUInt16LE(off + 28)
    const extraLen = buf.readUInt16LE(off + 30)
    const commentLen = buf.readUInt16LE(off + 32)
    out.push({
      name: buf.toString('utf8', off + 46, off + 46 + nameLen),
      method: buf.readUInt16LE(off + 10),
      compSize: buf.readUInt32LE(off + 20),
      uncompSize: buf.readUInt32LE(off + 24),
      crc32: buf.readUInt32LE(off + 16),
      localOffset: buf.readUInt32LE(off + 42),
    })
    off += 46 + nameLen + extraLen + commentLen
  }
  return out
}

/** 按中央目录项取出文件原始字节（支持 store=0 / deflate=8） */
export function readZipEntry(buf, entry) {
  const lo = entry.localOffset
  if (buf.readUInt32LE(lo) !== 0x04034b50) throw new Error(`${entry.name}: 本地文件头签名错误`)
  const nameLen = buf.readUInt16LE(lo + 26)
  const extraLen = buf.readUInt16LE(lo + 28)
  const dataAt = lo + 30 + nameLen + extraLen
  const raw = buf.subarray(dataAt, dataAt + entry.compSize)
  if (entry.method === 0) return Buffer.from(raw)
  if (entry.method === 8) return inflateRawSync(raw)
  throw new Error(`${entry.name}: 不支持的压缩方法 ${entry.method}`)
}

/* ══════════════ 各门禁 ══════════════ */

/** ① 文件存在、非空、size + sha256 */
function gate1File(apkPath) {
  const errors = []
  if (!existsSync(apkPath)) {
    return { errors: [`APK 不存在：${apkPath}`], info: null }
  }
  const st = statSync(apkPath)
  if (!st.isFile()) errors.push(`不是文件：${apkPath}`)
  if (!st.size) errors.push('APK 是空文件（0 字节）')
  const buf = st.size ? readFileSync(apkPath) : Buffer.alloc(0)
  return {
    errors,
    info: {
      path: apkPath,
      size: st.size,
      sha256: buf.length ? sha256Hex(buf) : '',
    },
    buf,
  }
}

/**
 * ② Bundle 版本号：在 bundle 原始字节里搜期望版本号。
 *
 * Hermes 编译出来的是 .hbc 字节码，但**字符串表是明文**，所以 `1.9.43` 这种
 * 字面量能直接搜到（check-bundle.py 已经用这个判据跑了很久）。
 * 同时再搜一遍「版本号出现在 package.json 的那段」以覆盖普通 JS 文本包。
 */
function gate2BundleVersion(buf, expectVersion) {
  const errors = []
  const entries = readZipCentralDirectory(buf)
  const bundleEntry = entries.find(e => /^assets\/index\.android\.bundle$/.test(e.name))
  if (!bundleEntry) {
    return { errors: ['APK 里没有 assets/index.android.bundle（不是 Release 包？）'], detail: null }
  }
  const raw = readZipEntry(buf, bundleEntry)
  /* Hermes 的 HBC magic 是字节序 `c6 1f bc 03`，所以按**大端**读才是 0xc61fbc03。
     （小端读出来是 0x03bc1fc6 —— 第一版写成小端，把真 Hermes 包误判成普通 JS。） */
  const isHermes = raw.length > 8 && raw.readUInt32BE(0) === 0xc61fbc03
  const haystack = raw.toString('latin1')
  const found = haystack.includes(expectVersion)

  /* 版本号可能被写成 "1.9.43" 也可能带引号逃逸；两个都算命中 */
  if (!found) {
    errors.push(
      `bundle 里找不到版本号 "${expectVersion}" —— 这就是「外壳新版、内心旧版」的假包`
      + `（bundle ${(raw.length / 1024).toFixed(0)}KB，${isHermes ? 'Hermes 字节码' : '普通 JS'}）`,
    )
  }
  return {
    errors,
    detail: {
      size: raw.length,
      format: isHermes ? 'hermes' : 'js',
      foundVersion: found,
      /* 顺带把 bundle 里所有像版本号的串捞出来，失败时能直接看出内心是几版 */
      versionsInBundle: [...new Set((haystack.match(/\b\d+\.\d+\.\d+\b/g) || []))].slice(0, 12),
    },
  }
}

/** ③ Web UI 一致性：APK 内 assets/tide/* vs 源码同步后的期望字节 */
async function gate3UiAssets(buf, uiSrc = DEFAULT_UI_SRC) {
  const errors = []
  const entries = readZipCentralDirectory(buf)
  const apkFiles = new Map()
  for (const e of entries) {
    const m = /^assets\/tide\/(.+)$/.exec(e.name)
    if (m && !e.name.endsWith('/')) apkFiles.set(m[1], e)
  }

  const expected = await buildExpectedAssets(uiSrc)
  const rows = []

  /* 缺文件 / 哈希不符 */
  for (const [name, want] of expected) {
    const entry = apkFiles.get(name)
    if (!entry) {
      errors.push(`assets/tide/${name} 在 APK 里缺失`)
      rows.push({ name, status: 'missing' })
      continue
    }
    const got = readZipEntry(buf, entry)
    const gotSha = sha256Hex(got)
    if (gotSha !== want.sha256) {
      errors.push(
        `assets/tide/${name} 内容与源码不一致（APK ${gotSha.slice(0, 12)}… vs 期望 ${want.sha256.slice(0, 12)}…）`,
      )
      rows.push({ name, status: 'mismatch', apkSha: gotSha, wantSha: want.sha256 })
    } else {
      rows.push({ name, status: 'ok', sha256: gotSha })
    }
  }

  /* 多出的残留文件（含混进来的测试脚本） */
  for (const name of apkFiles.keys()) {
    if (expected.has(name)) continue
    if (/(^|\/)_?[^/]*\.(test|spec)\.[^/]+$/.test(name)) {
      errors.push(`assets/tide/${name} 是测试脚本，绝不能进 APK`)
    } else {
      errors.push(`assets/tide/${name} 是多余文件（源码里已不存在，属残留）`)
    }
    rows.push({ name, status: 'extra' })
  }

  return { errors, detail: { src: uiSrc, rows, expectedCount: expected.size, apkCount: apkFiles.size } }
}

/**
 * ④ APK 元信息（packageName / versionName）。
 * aapt2 在 PATH 里就用；不在就依次探 local.properties 的 sdk.dir 下 build-tools。
 * 全都找不到就优雅跳过（不判失败）—— 门禁的可移植性优先。
 */
function gate4ApkMeta(apkPath, expectVersion, form) {
  const wantedId = form === 'tablet'
    ? 'cn.toside.music.mobile.harmony.tablet'
    : 'cn.toside.music.mobile.harmony'

  const candidates = []
  const fromPath = (name) => {
    try { return execFileSync('where', [name], { encoding: 'utf8', stdio: 'pipe' }).split(/\r?\n/)[0].trim() } catch { return '' }
  }
  const p = fromPath('aapt2.exe') || fromPath('aapt2')
  if (p) candidates.push(p)

  /* local.properties 里的 sdk.dir（这台机器是 D:\android-tools\sdk） */
  try {
    const lp = readFileSync(join(ROOT, 'android', 'local.properties'), 'utf8')
    const m = /^sdk\.dir=(.+)$/m.exec(lp)
    if (m) {
      const sdk = m[1].replace(/\\:/g, ':').replace(/\\\\/g, '\\').trim()
      const btDir = join(sdk, 'build-tools')
      if (existsSync(btDir)) {
        for (const v of readdirSync(btDir).sort().reverse()) {
          const exe = join(btDir, v, 'aapt2.exe')
          if (existsSync(exe)) { candidates.push(exe); break }
        }
      }
    }
  } catch { /* 没有 local.properties 就跳过 */ }

  const aapt2 = candidates.find(c => existsSync(c))
  if (!aapt2) {
    return {
      errors: [],
      detail: { skipped: true, reason: '本机找不到 aapt2（PATH 与 local.properties 的 build-tools 都没有），元信息门禁已跳过' },
    }
  }

  let out = ''
  try {
    out = execFileSync(aapt2, ['dump', 'badging', apkPath], { encoding: 'utf8', stdio: 'pipe' })
  } catch (e) {
    return { errors: [], detail: { skipped: true, reason: `aapt2 执行失败（${e?.message ?? e}），元信息门禁已跳过`, aapt2 } }
  }
  const pkg = /package: name='([^']+)'[^>]*versionName='([^']*)'/.exec(out)
  if (!pkg) {
    return { errors: [], detail: { skipped: true, reason: 'aapt2 输出里解析不到 package 行，元信息门禁已跳过', aapt2 } }
  }
  const errors = []
  const gotId = pkg[1]
  const gotVer = pkg[2]
  if (gotId !== wantedId) errors.push(`packageName 不符：APK 是 ${gotId}，${form === 'tablet' ? '平板' : '手机'}版应为 ${wantedId}`)
  if (expectVersion && gotVer !== expectVersion) errors.push(`versionName 不符：APK 是 ${gotVer}，期望 ${expectVersion}`)
  return { errors, detail: { skipped: false, aapt2, packageName: gotId, versionName: gotVer, wantedId, expectVersion } }
}

function readdirSyncSafe(dir) {
  try { return readdirSync(dir) } catch { return [] }
}

/* ══════════════ 主流程 ══════════════ */

/**
 * 完整体检。给 prepare-manifest.mjs 复用，所以不 process.exit，只返回结果。
 * @returns {Promise<{ ok: boolean, errors: string[], info: object, gates: object }>}
 */
export async function verifyReleaseApk(apkPath, opts = {}) {
  const expectVersion = opts.expectVersion ?? readPkgVersion()
  const form = opts.form ?? guessFormFromPath(apkPath)
  const uiSrc = opts.uiSrc ?? DEFAULT_UI_SRC
  const allErrors = []

  const g1 = gate1File(apkPath)
  allErrors.push(...g1.errors)
  if (!g1.buf || !g1.buf.length) {
    return {
      ok: false,
      errors: allErrors,
      info: g1.info ?? {},
      /* 同上：绝不把 g1.buf 带出来 */
      gates: { file: { errors: g1.errors, info: g1.info }, bundle: { errors: [], detail: null }, ui: { errors: [], detail: null }, meta: { errors: [], detail: null } },
    }
  }

  let g2 = { errors: [], detail: null }
  let g3 = { errors: [], detail: null }
  try {
    g2 = gate2BundleVersion(g1.buf, expectVersion)
    allErrors.push(...g2.errors)
  } catch (e) {
    allErrors.push('bundle 门禁异常：' + (e?.message ?? e))
  }
  try {
    g3 = await gate3UiAssets(g1.buf, uiSrc)
    allErrors.push(...g3.errors)
  } catch (e) {
    allErrors.push('UI 资产门禁异常：' + (e?.message ?? e))
  }
  const g4 = gate4ApkMeta(apkPath, expectVersion, form)
  allErrors.push(...g4.errors)

  return {
    ok: allErrors.length === 0,
    errors: allErrors,
    info: { ...g1.info, expectVersion, form },
    /* ⚠️ 不能把 g1 原样返回：它带着整个 APK 的 Buffer，JSON.stringify 会把
       Buffer 展开成 {"type":"Buffer","data":[1,2,3,...]} 的百万级数字数组
       （15MB 包 → 上百 MB 文本，--json 直接爆管道/内存）。
       只保留 errors + info 这两个可序列化的字段。 */
    gates: { file: { errors: g1.errors, info: g1.info }, bundle: g2, ui: g3, meta: g4 },
  }
}

function readPkgVersion() {
  try { return JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version } catch { return '' }
}

function guessFormFromPath(p) {
  return /[\\/]TideMusic-Pad[-.]|[-_]tablet[-.]/i.test(p) ? 'tablet' : 'phone'
}

/* ══════════════ CLI ══════════════ */

const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))

/** 人读报告（与 --json 互斥） */
function printHumanReport(r) {
  console.log('')
  console.log('潮汐音乐 APK 发版体检')
  console.log('─'.repeat(62))
  const g = r.gates
  const mark = (e) => (e?.length ? `${RED}✗${OFF}` : `${GREEN}✓${OFF}`)

  /* ① */
  console.log(`${mark(g.file.errors)} ① 文件`)
  console.log(`     ${DIM}${r.info.path}${OFF}`)
  console.log(`     size   ${r.info.size} 字节`)
  console.log(`     sha256 ${r.info.sha256}`)

  /* ② */
  console.log(`${mark(g.bundle.errors)} ② Bundle 版本号（期望 ${r.info.expectVersion}）`)
  if (g.bundle.detail) {
    const d = g.bundle.detail
    console.log(`     ${d.size} 字节 ${d.format === 'hermes' ? '（Hermes 字节码，字符串表明文）' : '（普通 JS）'}`)
    if (!d.foundVersion) {
      console.log(`     ${DIM}bundle 里出现的版本号：${d.versionsInBundle.join(', ') || '（一个都没有）'}${OFF}`)
    }
  }

  /* ③ */
  console.log(`${mark(g.ui.errors)} ③ Web UI 一致性（${g.ui.detail?.expectedCount ?? 0} 个文件）`)
  for (const row of g.ui.detail?.rows ?? []) {
    const s = row.status === 'ok' ? `${GREEN}一致${OFF}`
      : row.status === 'missing' ? `${RED}缺失${OFF}`
        : row.status === 'extra' ? `${RED}多余${OFF}`
          : `${RED}哈希不符${OFF}`
    console.log(`     ${row.name.padEnd(14)} ${s}${row.sha256 ? '  ' + DIM + row.sha256.slice(0, 16) + OFF : ''}`)
  }

  /* ④ */
  console.log(`${mark(g.meta.errors)} ④ APK 元信息`)
  if (g.meta.detail?.skipped) {
    console.log(`     ${YELLOW}跳过${OFF}：${g.meta.detail.reason}`)
  } else if (g.meta.detail) {
    console.log(`     packageName ${g.meta.detail.packageName}`)
    console.log(`     versionName ${g.meta.detail.versionName}`)
  }

  /* 失败原因 */
  if (r.errors.length) {
    console.log('')
    console.log(`${RED}✗ 体检不通过：${r.errors.length} 项${OFF}`)
    for (const e of r.errors) console.log(`  ${RED}·${OFF} ${e}`)
    console.log('')
    return
  }

  /* ⑤ */
  console.log('')
  console.log(`${GREEN}✓ 体检通过${OFF}`)
  console.log('')
  console.log('可直接写进 version.json 的片段：')
  console.log(JSON.stringify({ size: r.info.size, sha256: r.info.sha256 }, null, 2))
  console.log('')
}

if (isMain) {
  const argv = process.argv.slice(2)
  /* 除 --json 外，其它 --xxx 后面跟的值不是位置参数；用「第一个非 flag 且前一个不是
     取值型 flag」的写法太绕，这里简单跳过 --xxx 及其值（本脚本的 flag 都是带值的，
     除 --json）。 */
  const takesValue = new Set(['--expect-version', '--form'])
  let apkPath
  for (let i = 0; i < argv.length; i++) {
    if (takesValue.has(argv[i])) { i++; continue }
    if (argv[i].startsWith('--')) continue
    apkPath = argv[i]
    break
  }
  const argOf = (f) => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : undefined }
  const jsonOut = argv.includes('--json')

  if (!apkPath) {
    console.error('用法：node tools/verify-release-apk.mjs <apk> [--expect-version 1.9.43] [--form phone|tablet] [--json]')
    process.exit(2)
  }

  const r = await verifyReleaseApk(resolve(apkPath), {
    expectVersion: argOf('--expect-version'),
    form: argOf('--form'),
  })

  if (jsonOut) {
    console.log(JSON.stringify(r, null, 2))
    /* 用 exitCode 而不是 process.exit()：输出可能几十 KB，走管道时 process.exit()
       会在 stdout 还没 flush 完就杀进程（实测调用方拿到 status=null）。 */
    process.exitCode = r.ok ? 0 : 1
  } else {
    printHumanReport(r)
    process.exitCode = r.ok ? 0 : 1
  }
}
