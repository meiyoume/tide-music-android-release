#!/usr/bin/env node
/**
 * 把潮汐 Web UI 同步进安卓 assets（干净同步版）
 *
 * 与旧的 tools/sync-tide-assets.mjs 的关系：
 *   · **变换口径完全一致**（都走 tools/_ui-assets-lib.mjs 的 transform：
 *     JS 用 terser 只去注释空白、CSS 去注释折叠空白、HTML 原样），所以
 *     verify-release-apk.mjs 能用同一份期望字节去校验 APK，不会误报；
 *   · 旧脚本只「覆盖写 5 个文件」，从不删目标目录里的东西 —— 一旦某个文件被
 *     改名/删掉，APK 里就会残留一个没人引用的旧文件（唐突的体积 + 潜在串味）。
 *     这个脚本**先清空目标目录**再拷，且默认排除一切开发/测试产物。
 *
 * 用法：
 *   node tools/sync-ui-assets.mjs --dry-run     # 只打印差异，不写盘（先跑这个）
 *   node tools/sync-ui-assets.mjs               # 清空目标目录后重新同步（压缩）
 *   node tools/sync-ui-assets.mjs --raw         # 原样拷贝（排查压缩问题时用）
 *   TIDE_UI_SRC=D:/path/to/ui node tools/sync-ui-assets.mjs
 *
 * ⚠️ 它是旧脚本的超集：压缩口径一致、但多了「清空 + 排除 + 摘要 + dry-run」。
 *    两个脚本可以共存，**发版流程一律用这个**（旧的留着当排查工具）。
 */
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join, dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  DEFAULT_UI_SRC,
  RUNTIME_FILES,
  buildExpectedAssets,
  listUnexpectedFiles,
  sha256Hex,
} from './_ui-assets-lib.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '..')
export const DEFAULT_DEST = join(ROOT, 'android', 'app', 'src', 'main', 'assets', 'tide')

const kb = n => (n / 1024).toFixed(1) + ' KB'

/** 目录里现有的全部文件（相对路径 → 大小） */
function snapshotDir(dir) {
  const out = new Map()
  if (!existsSync(dir)) return out
  const walk = (d, prefix) => {
    for (const name of readdirSync(d)) {
      const abs = join(d, name)
      const rel = prefix ? prefix + '/' + name : name
      let st
      try { st = statSync(abs) } catch { continue }
      if (st.isDirectory()) walk(abs, rel)
      else out.set(rel, st.size)
    }
  }
  walk(dir, '')
  return out
}

/**
 * 执行同步。
 * @param {object} opts
 * @param {string} [opts.src]   源码目录
 * @param {string} [opts.dest]  目标目录
 * @param {boolean} [opts.dryRun]
 * @param {boolean} [opts.raw]
 * @param {boolean} [opts.quiet]
 * @returns {Promise<{ written: number, removed: number, files: {name,size,sha256}[], diffs: object }>}
 */
export async function syncUiAssets(opts = {}) {
  const src = opts.src ?? DEFAULT_UI_SRC
  const dest = opts.dest ?? DEFAULT_DEST
  const dryRun = !!opts.dryRun
  const raw = !!opts.raw
  const log = opts.quiet ? () => {} : console.log

  if (!existsSync(src) || !statSync(src).isDirectory()) {
    throw new Error(`界面源目录不存在：${src}（可用 TIDE_UI_SRC 指定）`)
  }

  const expected = await buildExpectedAssets(src, { raw })
  const before = snapshotDir(dest)

  /* 目标目录里不该存在的东西：不在 expected 里的一律清掉
     （这正是「残留旧文件进 APK」的根治点） */
  const stale = [...before.keys()].filter(rel => !expected.has(rel))

  const written = []
  for (const [name, info] of expected) {
    const prevSize = before.get(name)
    const changed = prevSize === undefined || prevSize !== info.size
    written.push({ name, size: info.size, sha256: info.sha256, changed, prevSize })
  }

  const unexpected = listUnexpectedFiles(src)

  if (!dryRun) {
    /* 先清空：把整个目标目录删掉重建，比「逐个删残留」更彻底
       （空目录、软链接、大小写差异都不会漏） */
    rmSync(dest, { recursive: true, force: true })
    mkdirSync(dest, { recursive: true })
    for (const [name, info] of expected) {
      writeFileSync(join(dest, name), info.bytes)
    }
  }

  const total = [...expected.values()].reduce((n, i) => n + i.size, 0)

  log('')
  log(`源   ${src}`)
  log(`目标 ${dest}${dryRun ? '   [dry-run：未写盘]' : ''}`)
  log('')
  for (const w of written) {
    const mark = w.prevSize === undefined ? '新增' : w.changed ? '更新' : '不变'
    log(`  ${mark}  ${w.name.padEnd(12)} ${kb(w.size).padStart(9)}  sha256 ${w.sha256.slice(0, 16)}`)
  }
  if (stale.length) {
    log('')
    for (const rel of stale) log(`  清理  ${rel}`)
  } else {
    log('')
    log('  没有残留文件需要清理')
  }
  if (unexpected.length) {
    log('')
    log(`  ⚠️ 源码目录里还有 ${unexpected.length} 个未纳入白名单的资源（不会进 APK）：`)
    log('     ' + unexpected.slice(0, 8).join(', ') + (unexpected.length > 8 ? ' …' : ''))
  }

  log('')
  log(`✓ ${dryRun ? '预览' : '已同步'} ${expected.size} 个文件，共 ${kb(total)}` +
    (stale.length ? `，清理 ${stale.length} 个残留` : ''))
  if (!dryRun) log('  改完界面记得重新打包，assets 不会热更新。')

  return {
    written: expected.size,
    removed: stale.length,
    files: written.map(w => ({ name: w.name, size: w.size, sha256: w.sha256 })),
    stale,
  }
}

/* ── CLI ── */
const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))
if (isMain) {
  const argv = process.argv.slice(2)
  syncUiAssets({
    src: process.env.TIDE_UI_SRC || undefined,
    dryRun: argv.includes('--dry-run'),
    raw: argv.includes('--raw'),
  }).then(r => {
    if (argv.includes('--json')) console.log(JSON.stringify(r, null, 2))
  }).catch(err => {
    console.error('✗ 同步失败：' + (err?.message ?? err))
    process.exit(1)
  })
}
