#!/usr/bin/env node
/**
 * version.json 的发版签名工具（离线 Ed25519）
 *
 *   node tools/sign-manifest.mjs --keygen                生成密钥对（私钥落 .secrets/）
 *   node tools/sign-manifest.mjs --keygen --force        覆盖已有私钥
 *   node tools/sign-manifest.mjs --sign <manifest.json>   计算签名并回写 sig 字段
 *   node tools/sign-manifest.mjs --sign <f> --pubkey <b64>  签完用指定公钥做自检（测试/轮换用）
 *   node tools/sign-manifest.mjs --verify <manifest.json> 用内置公钥验签（退出码 0 = 通过）
 *   node tools/sign-manifest.mjs --verify <f> --pubkey <b64>  用指定公钥验
 *
 * 私钥来源：环境变量 TIDE_MANIFEST_PRIVATE_KEY（base64，64 字节）优先，
 *          其次是 .secrets/manifest-ed25519.key。
 *
 * ⚠️ .secrets/ 已在 .gitignore 里。私钥绝不能进仓库、进 APK、进聊天记录。
 *
 * 签名原文的口径**必须**与 src/utils/manifestSig.js 完全一致，所以这里直接
 * import 那个模块（而不是再抄一遍 canonicalJSON）—— 抄一份就一定会漂。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import nacl from 'tweetnacl'

/* 工程的 package.json 没有 "type": "module"，直接 import 那个 .js 会让 Node 打一条
   MODULE_TYPELESS_PACKAGE_JSON 警告。这里静音（只影响这个 CLI 输出，不影响行为）。 */
process.env.NODE_NO_WARNINGS = '1'

/* 签名原文的口径**必须**与客户端逐字节一致，所以直接 import 那个模块 ——
   在那儿再抄一份 canonicalJSON 就一定会漂（改了一边忘了另一边，签名就静默失效）。 */
const {
  MANIFEST_PUBLIC_KEYS,
  base64ToBytes,
  canonicalizeManifest,
  verifyManifestSignature,
} = await import('../src/utils/manifestSig.js')

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '..')
const SECRET_DIR = join(ROOT, '.secrets')
const SECRET_FILE = join(SECRET_DIR, 'manifest-ed25519.key')

const argv = process.argv.slice(2)
const has = f => argv.includes(f)
const valOf = f => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : null }

const b64 = bytes => Buffer.from(bytes).toString('base64')

function die(msg, code = 1) {
  console.error('✗ ' + msg)
  process.exit(code)
}

/* ───────────── keygen ───────────── */

function keygen() {
  if (existsSync(SECRET_FILE) && !has('--force')) {
    die(`私钥已存在于 ${SECRET_FILE}\n  要覆盖请显式加 --force（覆盖后**旧签名全部作废**）`)
  }
  const kp = nacl.sign.keyPair()
  mkdirSync(SECRET_DIR, { recursive: true })
  writeFileSync(SECRET_FILE, b64(kp.secretKey) + '\n', 'utf8')
  const pub = b64(kp.publicKey)
  console.log('✓ 已生成 Ed25519 密钥对')
  console.log('  私钥：' + SECRET_FILE + '  （已在 .gitignore，切勿提交）')
  console.log('  公钥 base64：' + pub)
  console.log('')
  console.log('下一步：把公钥追加到 src/utils/manifestSig.js 的 MANIFEST_PUBLIC_KEYS，')
  console.log('然后 `node tools/sign-manifest.mjs --sign version.json`。')
}

/* ───────────── sign ───────────── */

function readSecret() {
  const fromEnv = process.env.TIDE_MANIFEST_PRIVATE_KEY
  if (fromEnv && fromEnv.trim()) return fromEnv.trim()
  if (!existsSync(SECRET_FILE)) die('找不到私钥：' + SECRET_FILE + '（先跑 --keygen，或用 TIDE_MANIFEST_PRIVATE_KEY 环境变量）')
  const raw = readFileSync(SECRET_FILE, 'utf8').trim()
  if (!raw) die('私钥文件是空的：' + SECRET_FILE)
  return raw
}

function sign(pathArg) {
  if (!pathArg) die('用法：--sign <manifest.json>')
  const path = resolve(pathArg)
  if (!existsSync(path)) die('找不到文件：' + path)
  const secret = base64ToBytes(readSecret())
  if (secret.length !== 64) die('私钥长度不对（期望 64 字节 base64，实际 ' + secret.length + '）')

  const raw = readFileSync(path, 'utf8')
  let manifest
  try { manifest = JSON.parse(raw) } catch (e) { die('JSON 解析失败：' + e.message) }
  if (!manifest || typeof manifest !== 'object') die('manifest 必须是对象')

  /* 先清掉旧 sig 再算：canonicalizeManifest 本身会排除 sig，这里显式删一遍
     只是为了让回写后的文件里 sig 落在末尾、不残留旧值 */
  delete manifest.sig
  const msg = canonicalizeManifest(manifest)
  const sigBytes = nacl.sign.detached(msg, secret)
  const sig = b64(sigBytes)

  /* 回验：签完立刻验一次，防止「私钥和公钥不是一对」这种事故。
     默认用内置公钥；--pubkey 时用给定的（测试/轮换前的试签）。 */
  const checkKeys = valOf('--pubkey') ? [valOf('--pubkey')] : MANIFEST_PUBLIC_KEYS
  const signed = { ...manifest, sig }
  if (!verifyManifestSignature(signed, checkKeys)) {
    const pubOfSecret = b64(nacl.sign.keyPair.fromSecretKey(secret).publicKey)
    die('签完自验失败 —— 这把私钥对应的公钥不在 MANIFEST_PUBLIC_KEYS 里。\n'
      + '  私钥对应公钥：' + pubOfSecret + '\n'
      + '  请把它加进 src/utils/manifestSig.js 后重签。')
  }

  writeFileSync(path, JSON.stringify(signed, null, 2) + '\n', 'utf8')
  console.log('✓ 已签名并回验通过：' + path)
  console.log('  sig：' + sig)
}

/* ───────────── verify ───────────── */

function verify(pathArg) {
  if (!pathArg) die('用法：--verify <manifest.json> [--pubkey <b64>]')
  const path = resolve(pathArg)
  if (!existsSync(path)) die('找不到文件：' + path)
  let manifest
  try { manifest = JSON.parse(readFileSync(path, 'utf8')) } catch (e) { die('JSON 解析失败：' + e.message) }
  const keys = valOf('--pubkey') ? [valOf('--pubkey')] : MANIFEST_PUBLIC_KEYS
  const okFlag = verifyManifestSignature(manifest, keys)
  if (!okFlag) {
    console.error('✗ 验签失败：' + path)
    console.error('  （无 sig / sig 长度不对 / 内容被改过 / 公钥不匹配，四者之一）')
    process.exit(1)
  }
  console.log('✓ 验签通过：' + path)
}

/* ───────────── 入口 ───────────── */

if (has('--keygen')) keygen()
else if (has('--sign')) sign(valOf('--sign') || argv[argv.indexOf('--sign') + 1])
else if (has('--verify')) verify(valOf('--verify') || argv[argv.indexOf('--verify') + 1])
else {
  console.log(`用法：
  node tools/sign-manifest.mjs --keygen [--force]
  node tools/sign-manifest.mjs --sign <manifest.json>
  node tools/sign-manifest.mjs --verify <manifest.json> [--pubkey <base64>]`)
}
