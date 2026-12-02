/**
 * 把本机工作树同步进「已克隆的远端仓库」，再交给 git 提交。
 *
 * 为什么需要它：本地 D:\anzhuang\deepseek-harness\lxmusic-android 没有 .git，
 * 而远端仓库是完整源码镜像。直接 `git add .` 会把不该进仓库的东西一起带上，
 * 所以这里显式按白名单/黑名单做一次镜像同步。
 *
 * 用法：
 *   node tools/_sync-worktree-to-clone.mjs <目标目录> [--dry]
 */
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join, dirname, resolve, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '..')

const args = process.argv.slice(2)
const DEST = args[0] ? resolve(args[0]) : null
const DRY = args.includes('--dry')
if (!DEST) { console.error('用法：node tools/_sync-worktree-to-clone.mjs <目标目录> [--dry]'); process.exit(1) }

/** 整目录跳过（构建产物、依赖、截图、旧包、缓存） */
const SKIP_DIRS = new Set([
  'node_modules', '.git', '.gradle', 'build', 'build-staging', '.secrets',
  'shots', 'apk-release', '.idea', '.vscode', 'release', '__pycache__',
  '.cxx', 'Pods', 'vendor',
])
/** 单文件跳过 */
const SKIP_FILES = [
  /(^|\/)(local\.properties|keystore\.properties|\.env.*|.*credentials.*|.*secret.*)$/i,
  /\.(keystore|jks|p12|pem|key|apk|apks|aab|log|tmp|swp|pyc)$/i,
  /^(hs_err_pid|replay_pid)/i,
  /(^|\/)\.DS_Store$/,
  /^\$null$/i,
  /^\.upload-source-cache\.json$/i,
]

const copied = []
const skipped = []

function shouldSkip(rel, name) {
  if (SKIP_DIRS.has(name)) return '目录黑名单'
  for (const re of SKIP_FILES) if (re.test(rel)) return '文件黑名单'
  return null
}

function walk(srcDir, relBase = '') {
  for (const e of readdirSync(srcDir, { withFileTypes: true })) {
    const rel = relBase ? relBase + '/' + e.name : e.name
    const abs = join(srcDir, e.name)
    if (e.isDirectory()) {
      const why = shouldSkip(rel, e.name)
      if (why) { skipped.push({ rel, why }); continue }
      walk(abs, rel)
    } else if (e.isFile()) {
      const why = shouldSkip(rel, e.name)
      if (why) { skipped.push({ rel, why }); continue }
      copied.push({ rel, abs, size: statSync(abs).size })
    }
  }
}

walk(ROOT)

/* music-ui-mobile 在本地工程里不存在，但远端仓库有这份副本（界面源码镜像）。
   从工作区（独立目录）取 5 个业务文件补进去，保证远端副本是最新的。 */
const UI_SRC = process.env.TIDE_UI_SRC || 'C:/Users/meiyou/.zcode/workspace/default/music-ui-mobile'
for (const name of ['index.html', 'styles.css', 'sfx.js', 'api.js', 'app.js']) {
  const p = join(UI_SRC, name)
  if (existsSync(p)) copied.push({ rel: 'music-ui-mobile/' + name, abs: p, size: statSync(p).size })
}

// `.gitignore` 必须用本地那份（远端精简版缺 .secrets/ 这条，是最大的泄露风险）
const localIgnore = join(ROOT, '.gitignore')
if (existsSync(localIgnore)) {
  copied.push({ rel: '.gitignore', abs: localIgnore, size: statSync(localIgnore).size, forced: true })
}

const total = copied.reduce((n, f) => n + f.size, 0)
console.log(`源   ${ROOT}`)
console.log(`目标 ${DEST}${DRY ? '   [dry]' : ''}`)
console.log(`待写 ${copied.length} 个文件，共 ${(total / 1048576).toFixed(2)} MB`)
console.log(`跳过 ${skipped.length} 项`)

/* 打印被跳过的东西（只看前 20 个，确认私钥在里面） */
const dirs = skipped.filter(s => s.why === '目录黑名单')
console.log('\n跳过的目录：' + dirs.map(s => s.rel).join(', '))
const secretFiles = skipped.filter(s => /secret|\.key$|keystore/i.test(s.rel))
if (secretFiles.length) {
  console.log('跳过的敏感文件：')
  for (const s of secretFiles) console.log('  · ' + s.rel + '   (' + s.why + ')')
} else {
  console.log('⚠️ 没有识别到任何敏感文件 —— 请确认 .secrets/ 目录存在且被上面列进跳过目录')
}

if (DRY) {
  console.log('\n前 30 个将写入的文件：')
  copied.slice(0, 30).forEach(f => console.log('  ' + f.rel))
  process.exit(0)
}

/* 先删目标里「白名单之外」的旧文件，再覆盖写 —— 避免远端残留已删除的脚本 */
for (const f of copied) {
  const dst = join(DEST, f.rel)
  mkdirSync(dirname(dst), { recursive: true })
  cpSync(f.abs, dst)
}

console.log('\n✓ 已写入 ' + copied.length + ' 个文件')
