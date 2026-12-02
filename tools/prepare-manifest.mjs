#!/usr/bin/env node
/**
 * 一键生成 + 签名 version.json（发版最后一步，消灭「忘签名」）
 *
 * 流程（任何一步失败都立刻中止，绝不产出半成品清单）：
 *   1. 对 --phone / --tablet 两个 APK 各跑一遍 verify-release-apk 的**全套门禁**
 *   2. 用 --base 那份旧 manifest 做模板，滚动 history（保留最近 5 条）
 *   3. 回填新版本号、notes、url/mirrors 里的版本号、精确 size/sha256
 *   4. 用 .secrets 的私钥签 Ed25519 sig，并立刻回验
 *   5. 写到 --out（默认 build-staging/version-<ver>.json）
 *
 * 用法：
 *   node tools/prepare-manifest.mjs \
 *     --phone build-staging/TideMusic-v1.9.43-arm64.apk \
 *     --tablet build-staging/TideMusic-Pad-v1.9.43-arm64.apk \
 *     --base build-staging/version-1.9.42.json \
 *     --notes-file build-staging/release-notes-1.9.43.md \
 *     --out build-staging/version-1.9.43.json
 *
 *   也支持只给 --phone（测试或只发单端）：
 *   node tools/prepare-manifest.mjs --phone <apk> --base <old.json> --notes "一行说明"
 *
 * ⚠️ 它**只写本地文件**：不上传、不碰远端 version.json、不改 package.json。
 */
import { copyFileSync, existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { verifyReleaseApk } from './verify-release-apk.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '..')

const REPO_OWNER = 'meiyoume'
const REPO_NAME = 'tide-music-android-release'
const HISTORY_KEEP = 5

const argv = process.argv.slice(2)
const argOf = (flag) => { const i = argv.indexOf(flag); return i >= 0 ? argv[i + 1] : undefined }
const has = (flag) => argv.includes(flag)

function die(msg) {
  console.error('✗ ' + msg)
  process.exit(1)
}

function readPkgVersion() {
  return JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version
}

/**
 * 生成一份带签名的 manifest（纯函数式：不发网络、不读私钥外的任何外部状态）。
 * 给 _release-gate.test.mjs 复用。
 *
 * @param {object} o
 * @param {{version?: string, notes?: string, history?: Array}} o.base  旧 manifest
 * @param {string} o.version  新版本号
 * @param {string} o.notes    新版说明
 * @param {object} [o.phone]  { url, mirrors, sha256, size }
 * @param {object} [o.tablet] 同上
 * @returns {object} 新 manifest（尚未签名）
 */
export function buildManifest(o) {
  const base = o.base && typeof o.base === 'object' ? o.base : {}
  const version = String(o.version)
  const prevVersion = base.version ? String(base.version) : ''

  /* history 滚动：新版的上一版（base.version + base.notes）进 history 头部，
     其余按原样保留，最后裁到 5 条。去重同版本，防止连发两次同号时越滚越脏。 */
  const prevHistory = Array.isArray(base.history) ? base.history : []
  const history = []
  if (prevVersion && prevVersion !== version) {
    history.push({ version: prevVersion, notes: String(base.notes ?? '') })
  }
  for (const h of prevHistory) {
    if (!h || typeof h !== 'object' || !h.version) continue
    if (String(h.version) === version) continue
    if (history.some(x => String(x.version) === String(h.version))) continue
    history.push({ version: String(h.version), notes: String(h.notes ?? h.desc ?? '') })
  }

  const mkApk = (cfg, form) => {
    if (!cfg) return null
    const fileName = form === 'tablet'
      ? `TideMusic-Pad-v${version}-arm64.apk`
      : `TideMusic-v${version}-arm64.apk`
    const official = `https://github.com/${REPO_OWNER}/${REPO_NAME}/releases/download/v${version}/${fileName}`
    /* mirrors 里的版本号也跟着换：从 base 里继承 ghproxy 前缀是个隐式依赖，
       直接按当前 manifest 的官方地址重新拼，不给「上一版的镜像」留机会。 */
    return {
      url: cfg.url || official,
      mirrors: [
        `https://gh-proxy.com/${official}`,
        `https://ghproxy.net/${official}`,
        `https://ghfast.top/${official}`,
      ],
      sha256: cfg.sha256,
      size: cfg.size,
    }
  }

  const apk = {}
  if (o.phone) apk.phone = mkApk(o.phone, 'phone')
  if (o.tablet) apk.tablet = mkApk(o.tablet, 'tablet')

  const out = {
    version,
    notes: String(o.notes ?? ''),
    history: history.slice(0, HISTORY_KEEP),
  }
  if (Object.keys(apk).length) out.apk = apk
  return out
}

/**
 * 签名（与 tools/sign-manifest.mjs 走同一份 canonicalizeManifest + 同一把私钥）。
 * 抽成函数而不是直接调 CLI：测试里要用临时密钥签，走 CLI 就只能读 .secrets。
 */
export async function signManifestObject(manifest, secretKeyBase64, publicKeysBase64) {
  const nacl = (await import('tweetnacl')).default
  const { canonicalizeManifest, base64ToBytes, verifyManifestSignature, MANIFEST_PUBLIC_KEYS } =
    await import('../src/utils/manifestSig.js')

  const body = { ...manifest }
  delete body.sig
  const secret = base64ToBytes(secretKeyBase64)
  if (secret.length !== 64) throw new Error(`私钥长度不对（期望 64 字节，实际 ${secret.length}）`)
  const sig = Buffer.from(nacl.sign.detached(canonicalizeManifest(body), secret)).toString('base64')
  const signed = { ...body, sig }

  /* 回验：默认用内置公钥；测试用临时密钥时由调用方传 publicKeysBase64 覆盖 */
  const keys = publicKeysBase64 ?? MANIFEST_PUBLIC_KEYS
  if (!verifyManifestSignature(signed, keys)) {
    throw new Error('签完自验失败 —— 私钥对应的公钥不在给定的公钥表里')
  }
  return signed
}

function readSecretKey() {
  const fromEnv = process.env.TIDE_MANIFEST_PRIVATE_KEY
  if (fromEnv && fromEnv.trim()) return fromEnv.trim()
  const f = join(ROOT, '.secrets', 'manifest-ed25519.key')
  if (!existsSync(f)) die('找不到私钥：' + f + '（先跑 node tools/sign-manifest.mjs --keygen）')
  const raw = readFileSync(f, 'utf8').trim()
  if (!raw) die('私钥文件是空的：' + f)
  return raw
}

/* ══════════════ CLI ══════════════ */

const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))
if (isMain) {
  const version = argOf('--version') || readPkgVersion()
  if (!/^\d+\.\d+\.\d+$/.test(version)) die(`版本号不合法：${version}（期望 x.y.z，或修 package.json）`)

  const phonePath = argOf('--phone')
  const tabletPath = argOf('--tablet')
  if (!phonePath && !tabletPath) die('至少要给一个 --phone 或 --tablet')

  const basePath = argOf('--base')
  let base = {}
  if (basePath) {
    if (!existsSync(basePath)) die('找不到 --base：' + basePath)
    base = JSON.parse(readFileSync(basePath, 'utf8'))
  }

  const notesFile = argOf('--notes-file')
  const notes = notesFile
    ? (existsSync(notesFile) ? readFileSync(notesFile, 'utf8') : die('找不到 --notes-file：' + notesFile))
    : (argOf('--notes') ?? '')

  console.log('')
  console.log(`准备 version.json：${version}`)
  console.log('─'.repeat(62))

  /* ① 两个包都过门禁 */
  const results = {}
  const jobs = []
  if (phonePath) jobs.push(['phone', phonePath])
  if (tabletPath) jobs.push(['tablet', tabletPath])

  for (const [form, p] of jobs) {
    console.log(`\n体检 ${form}：${p}`)
    const r = await verifyReleaseApk(resolve(p), { expectVersion: version, form })
    if (!r.ok) {
      console.error(`\n✗ ${form} 包装体检不通过，已中止（不会生成清单）：`)
      for (const e of r.errors) console.error('  · ' + e)
      process.exit(1)
    }
    console.log(`  ✓ ${form} 通过   size ${r.info.size}   sha256 ${r.info.sha256}`)
    results[form] = { size: r.info.size, sha256: r.info.sha256, url: '' }
  }

  /* ② 组装 */
  const manifest = buildManifest({
    base,
    version,
    notes,
    phone: results.phone,
    tablet: results.tablet,
  })

  /* ③ 签名 + 回验 */
  const signed = await signManifestObject(manifest, readSecretKey())
  console.log('\n✓ 已签名并回验通过')
  console.log('  sig：' + signed.sig)

  /* ④ 落盘 */
  const outPath = resolve(argOf('--out') || join(ROOT, 'build-staging', `version-${version}.json`))
  mkdirSync(dirname(outPath), { recursive: true })
  writeFileSync(outPath, JSON.stringify(signed, null, 2) + '\n', 'utf8')

  /* 顺手在同目录留一份不带 sig 的对照，方便人肉 review 时不必被长串干扰
     （不是必需品，删掉也无所谓，仅供核对） */
  console.log('\n✓ 已写出：' + outPath)
  console.log('  history 滚动到 ' + signed.history.length + ' 条（上限 ' + HISTORY_KEEP + '）')
  console.log('')
  console.log('下一步：把这份文件拷成仓库根目录的 version.json 并推送。')
  console.log('        （客户端会优先拉远端，本地产物只是发版素材）')
}
