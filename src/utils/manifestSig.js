/**
 * version.json 的 Ed25519 离线签名（客户端验签 + 发版工具共用）
 *
 * 为什么需要它：客户端并发拉 7 个 manifest 源（其中多个是第三方 ghproxy 代理），
 * 规则是「取版本号最高的一份」。任何**一个代理**被劫持，返回一个伪造的更高版本号
 * + 恶意 APK + 配套 sha256，客户端就会主动舍弃其余正常源去下那个包 —— sha256
 * 校验在这里帮不上忙（它防的是传输损坏，不防「源本身在骗你」）。
 *
 * 解法：manifest 用离线私钥签名，客户端内置公钥验签。没签名或签名不对的源直接
 * 丢弃，不参与版本排序。私钥只在发版机器上，不进仓库、不进 APK。
 *
 * 签名原文（必须与发版工具逐字节一致）：
 *   "tide-manifest-v1\n" + canonicalJSON(manifest 去掉顶层 sig)
 * canonicalJSON = 递归按 key 的 UTF-16 码点升序排序、无空白、数字用 JSON 默认格式化。
 * 这样改缩进、改键顺序、改换行都不会破坏签名，但只要动一个字符就验不过。
 *
 * 不依赖 TextEncoder / BigInt / WebCrypto：Hermes 上这些都是坑（TextEncoder 在
 * 老 Hermes 里没有，BigInt 需要额外编译选项），所以 UTF-8 编码走手写实现。
 */

import nacl from 'tweetnacl'

/**
 * 允许的 manifest 公钥（base64，32 字节 Ed25519 公钥）。
 *
 * 轮换方式：新公钥**追加**到数组末尾后发版；等老用户都升上来之后再删老公钥。
 * 任何一个公钥验签通过即视为合法，所以轮换期不会挂。
 */
export const MANIFEST_PUBLIC_KEYS = [
  /* 2026-12-02 生成（私钥在发版机的 .secrets/manifest-ed25519.key，不进仓库） */
  'miPoOMSOGqgPDylJU1yISnI91aedT98tnqo7oa5avek=',
]

/** 签名域前缀：换算法/换格式时才改它，改了就等于所有老签名作废 */
export const SIG_DOMAIN = 'tide-manifest-v1\n'

/** 手写 UTF-8 编码（不依赖 TextEncoder） */
export function utf8Bytes(str) {
  const out = []
  for (let i = 0; i < str.length; i++) {
    let c = str.charCodeAt(i)
    /* 代理对：JS 字符串是 UTF-16，emoji 之类要拼回来再按 4 字节编码 */
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < str.length) {
      const d = str.charCodeAt(i + 1)
      if (d >= 0xdc00 && d <= 0xdfff) {
        c = 0x10000 + ((c - 0xd800) << 10) + (d - 0xdc00)
        i++
      }
    }
    if (c < 0x80) out.push(c)
    else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f))
    else if (c < 0x10000) out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f))
    else out.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 0x3f), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f))
  }
  return Uint8Array.from(out)
}

/** base64 → Uint8Array（不依赖 atob / Buffer，Hermes 上没有前者的 polyfill） */
export function base64ToBytes(b64) {
  const CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
  const s = String(b64 || '').replace(/[\s=]+/g, '')
  if (!s) return new Uint8Array(0)
  const out = []
  let buf = 0
  let bits = 0
  for (let i = 0; i < s.length; i++) {
    const v = CHARS.indexOf(s[i])
    if (v < 0) return new Uint8Array(0)      // 非法字符：交给调用方当验签失败
    buf = (buf << 6) | v
    bits += 6
    if (bits >= 8) {
      bits -= 8
      out.push((buf >> bits) & 0xff)
    }
  }
  return Uint8Array.from(out)
}

/** 递归规范化：对象按 key 排序，数组保序，其余走 JSON.stringify */
export function canonicalJSON(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return '[' + value.map(canonicalJSON).join(',') + ']'
  const keys = Object.keys(value).sort()
  const parts = []
  for (const k of keys) {
    if (value[k] === undefined) continue        // 与 JSON.stringify 一致：跳过 undefined
    parts.push(JSON.stringify(k) + ':' + canonicalJSON(value[k]))
  }
  return '{' + parts.join(',') + '}'
}

/** 被签名的字节串：域前缀 + 去掉顶层 sig 的规范化 JSON */
export function canonicalizeManifest(manifest) {
  const body = {}
  if (manifest && typeof manifest === 'object') {
    for (const k of Object.keys(manifest)) {
      if (k === 'sig') continue
      body[k] = manifest[k]
    }
  }
  return utf8Bytes(SIG_DOMAIN + canonicalJSON(body))
}

/**
 * 验签。任何异常（缺 sig、base64 不合法、长度不对、公钥坏）都返回 false，
 * 绝不抛出去 —— 调用方在 fetchManifest 的循环里，抛了会打断其它源。
 */
export function verifyManifestSignature(manifest, publicKeysBase64 = MANIFEST_PUBLIC_KEYS) {
  try {
    if (!manifest || typeof manifest !== 'object') return false
    const sig = manifest.sig
    if (typeof sig !== 'string' || !sig) return false
    const sigBytes = base64ToBytes(sig)
    if (sigBytes.length !== 64) return false
    const msg = canonicalizeManifest(manifest)
    if (!msg.length) return false
    const keys = Array.isArray(publicKeysBase64) ? publicKeysBase64 : [publicKeysBase64]
    for (const k of keys) {
      if (!k || typeof k !== 'string') continue
      const pub = base64ToBytes(k)
      if (pub.length !== 32) continue
      try {
        if (nacl.sign.detached.verify(msg, sigBytes, pub)) return true
      } catch { /* 单个公钥坏掉不影响其它公钥 */ }
    }
    return false
  } catch {
    return false
  }
}
