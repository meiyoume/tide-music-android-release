/**
 * UI 资源清单 / 过滤 / 压缩 的**唯一**实现，供两处共用：
 *   · tools/sync-ui-assets.mjs   —— 把界面源码同步进 APK 的 assets/tide/
 *   · tools/verify-release-apk.mjs —— 校验 APK 里的 assets/tide/ 与源码一致
 *
 * 为什么必须共用：同步时 JS/CSS 会被压缩（见下面 transform 的说明），所以
 * 「APK 里的 app.js」与「源码里的 app.js」**字节天然不同**。如果校验端拿源码
 * 原始字节去比，就会永远误报不一致；如果同步端换成原样拷贝，又会丢掉压缩带来的
 * 冷启动收益。两边跑同一套变换，才是唯一能同时成立的写法。
 */

import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)

/** 界面源码默认目录（可用 TIDE_UI_SRC 覆盖） */
export const DEFAULT_UI_SRC =
  process.env.TIDE_UI_SRC || 'C:/Users/meiyou/.zcode/workspace/default/music-ui-mobile'

/**
 * 真正会被 WebView 加载的文件清单。
 *
 * 用**白名单**而不是「扫目录 + 黑名单」：界面目录里同时躺着大量开发产物
 * （shots/ 截图、tools/ 探针脚本、perf-*.html 性能量具、index.html.bak、
 * _seek-logic.test.mjs 测试……），用黑名单永远是漏的 —— 漏一个就把测试脚本
 * 打进 APK 了。白名单 + 下方 filters 双重保险。
 */
export const RUNTIME_FILES = ['index.html', 'styles.css', 'sfx.js', 'api.js', 'app.js']

/** 逐段排除规则（白名单之外再兜一层，防止有人把测试文件写进 RUNTIME_FILES） */
const EXCLUDE_RULES = [
  { test: (name, rel) => /(^|\/)_[^/]*\.test\.[^/]+$/.test(rel), why: '下划线开头的测试脚本' },
  { test: (name, rel) => /\.test\.[^/]+$/.test(rel), why: '测试文件' },
  { test: (name, rel) => /\.spec\.[^/]+$/.test(rel), why: 'spec 文件' },
  { test: (name, rel) => rel.split('/').some(seg => seg === '.git'), why: '.git 目录' },
  { test: (name, rel) => rel.split('/').some(seg => seg === 'node_modules'), why: 'node_modules' },
  { test: (name) => name === '.DS_Store' || name === 'Thumbs.db', why: '系统垃圾文件' },
  { test: (name) => /\.md$/i.test(name), why: 'Markdown 文档' },
  { test: (name) => /\.map$/i.test(name), why: 'source map' },
]

/** 返回排除原因；不排除则返回 null */
export function excludeReason(name, relPath = name) {
  for (const rule of EXCLUDE_RULES) {
    if (rule.test(name, relPath)) return rule.why
  }
  return null
}

/**
 * 去 CSS 注释 + 折叠空白。
 *
 * 逐字符扫描而不是正则替换：`content: "/*"` 这种字符串里的注释开头不能被吃掉。
 * 不删 `:` `+` `-` 周围的空格 —— `calc(a + b)` 和后代选择器 `a :hover` 都靠它们。
 */
export function minifyCss(css) {
  let out = ''
  let quote = null
  for (let i = 0; i < css.length; i++) {
    const c = css[i]
    if (quote) {
      out += c
      if (c === '\\') { out += css[++i] ?? ''; continue }
      if (c === quote) quote = null
      continue
    }
    if (c === '"' || c === "'") { quote = c; out += c; continue }
    if (c === '/' && css[i + 1] === '*') {
      const end = css.indexOf('*/', i + 2)
      i = end < 0 ? css.length : end + 1
      continue
    }
    out += c
  }
  return out
    .replace(/\s+/g, ' ')
    .replace(/\s*([{};,])\s*/g, '$1')
    .replace(/;}/g, '}')
    .trim()
}

/**
 * 把源码文本变成「会进 APK 的字节」。
 *
 *   raw=true  → 原样返回（排查压缩问题、或未来改用未压缩资源时）
 *   .js       → terser，但 **compress / mangle 全关**，只去注释和空白。
 *               代码里有依赖具体写法的钩子，让压缩器重写逻辑不值得为几十 KB 冒险。
 *   .css      → minifyCss（上面的逐字符版本）
 *   其它      → 原样（HTML 不动：内联 SVG sprite、空白敏感处多）
 */
export async function transform(name, code, { raw = false } = {}) {
  if (raw) return code
  if (name.endsWith('.js')) {
    const { minify } = require('terser')
    const res = await minify(code, {
      compress: false,
      mangle: false,
      format: { comments: false },
    })
    if (typeof res.code !== 'string') throw new Error(`${name} 压缩失败`)
    return res.code
  }
  if (name.endsWith('.css')) return minifyCss(code)
  return code
}

/**
 * 计算「同步后的期望产物」：{ relPath -> { bytes, sha256, size } }。
 * sync 与 verify 都用它，所以两边看到的一定是同一份字节。
 *
 * @param {string} srcDir 界面源码目录
 * @param {{ raw?: boolean, files?: string[] }} opts
 */
export async function buildExpectedAssets(srcDir = DEFAULT_UI_SRC, opts = {}) {
  const files = opts.files ?? RUNTIME_FILES
  const raw = !!opts.raw
  const out = new Map()
  for (const name of files) {
    if (excludeReason(name)) throw new Error(`清单里的 ${name} 命中了排除规则，拒绝同步`)
    let code
    try {
      code = readFileSync(join(srcDir, name), 'utf8')
    } catch {
      throw new Error(`界面源码缺少文件：${join(srcDir, name)}`)
    }
    const text = await transform(name, code, { raw })
    const bytes = Buffer.from(text, 'utf8')
    out.set(name, { bytes, size: bytes.length, sha256: sha256Hex(bytes) })
  }
  return out
}

/** 列出源码目录里**未通过白名单**但看起来像业务资源的文件（给同步脚本打警告用） */
export function listUnexpectedFiles(srcDir = DEFAULT_UI_SRC, files = RUNTIME_FILES) {
  let names = []
  try { names = readdirSync(srcDir) } catch { return [] }
  const allowed = new Set(files)
  return names.filter(name => {
    if (allowed.has(name)) return false
    try {
      if (!statSync(join(srcDir, name)).isFile()) return false
    } catch { return false }
    return /\.(js|mjs|css|html|json|png|jpg|svg|woff2?|ttf)$/i.test(name)
  })
}

/** 小写十六进制 sha256（Node 内置 crypto，零第三方依赖） */
export function sha256Hex(buf) {
  return require('node:crypto').createHash('sha256').update(buf).digest('hex')
}
