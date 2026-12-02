#!/usr/bin/env node
/**
 * 一键全量回归总入口
 *
 * 按顺序把前面 4 步加的所有静态检查与自动化测试跑一遍，最后汇总成一张总表。
 * 任何一项失败，总退出码就非 0（可挂到 CI 或发版前的手工流程里）。
 *
 * 用法：
 *   node tools/run-all-checks.mjs            # 全跑
 *   node tools/run-all-checks.mjs --only ui  # 只跑名字里带 ui 的项
 *   node tools/run-all-checks.mjs --fast     # 跳过 tsc（改一行业务代码时的快速回路）
 *
 * 各项都在**独立子进程**里跑：一项崩了不会污染下一项，退出码也干净。
 */
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join, dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '..')
const UI_DIR = process.env.TIDE_UI_SRC || 'C:/Users/meiyou/.zcode/workspace/default/music-ui-mobile'

const RED = '\x1b[31m'
const GREEN = '\x1b[32m'
const YELLOW = '\x1b[33m'
const DIM = '\x1b[2m'
const BOLD = '\x1b[1m'
const OFF = '\x1b[0m'

/** 每一项：{ key, name, cmd, args, cwd } */
const CHECKS = [
  {
    key: 'contract',
    name: '四端桥契约（UI 调用 / native / mock / 原生命令表）',
    run: () => runNode(join(ROOT, 'tools', 'check-bridge-contract.mjs'), ['--quiet'], ROOT),
  },
  {
    key: 'seek',
    name: '进度条 / Seek 状态机（47 项）',
    run: () => runNode(join(UI_DIR, '_seek-logic.test.mjs'), [], UI_DIR, UI_DIR),
  },
  {
    key: 'ui-smoke',
    name: '界面冒烟（9 项）',
    run: () => runNode(join(UI_DIR, '_ui-smoke.test.mjs'), [], UI_DIR, UI_DIR),
  },
  {
    key: 'updater',
    name: '更新器状态机与下载链路（38 项）',
    run: () => runNode(join(ROOT, 'tools', '_updater.test.mjs'), [], ROOT),
  },
  {
    key: 'bridge',
    name: 'WebView 通信桥（62 项）',
    run: () => runNode(join(ROOT, 'tools', '_bridge.test.mjs'), [], ROOT),
  },
  {
    key: 'manifest-sig',
    name: 'version.json  Ed25519 验签（50 项）',
    run: () => runNode(join(ROOT, 'tools', '_manifest-sig.test.mjs'), [], ROOT),
  },
  {
    key: 'release-gate',
    name: '构建防呆 / UI 同步 / APK 门禁 / 清单签名（本步新增）',
    run: () => runNode(join(ROOT, 'tools', '_release-gate.test.mjs'), [], ROOT),
  },
  {
    key: 'tsc',
    name: 'TypeScript 全量类型检查',
    run: () => runTsc(ROOT),
    slow: true,
  },
]

function runNode(script, args, cwd, mustExistIn) {
  if (mustExistIn && !existsSync(script)) {
    return { ok: false, code: 1, out: `找不到脚本：${script}` }
  }
  if (!existsSync(script)) return { ok: false, code: 1, out: `找不到脚本：${script}` }
  return runCmd(process.execPath, [script, ...args], cwd)
}

function runTsc(cwd) {
  /* 用工程自己的 tsc（node_modules/.bin 的 shim 在 Windows 上是 .cmd，走 shell 更稳） */
  const tscJs = join(cwd, 'node_modules', 'typescript', 'bin', 'tsc')
  if (existsSync(tscJs)) return runCmd(process.execPath, [tscJs, '--noEmit'], cwd)
  return runCmd('npx', ['tsc', '--noEmit'], cwd, { shell: true })
}

function runCmd(cmd, args, cwd, opts = {}) {
  const r = spawnSync(cmd, args, {
    cwd,
    encoding: 'utf8',
    shell: !!opts.shell,
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, FORCE_COLOR: '0', NO_COLOR: '1' },
  })
  const out = String(r.stdout || '') + String(r.stderr || '')
  return { ok: r.status === 0, code: r.status ?? 1, out }
}

/** 从测试输出里抠出「通过 N 项，失败 M 项」 */
function parseCounts(out) {
  const m = /通过\s+(\d+)\s+项[，,]\s*失败\s+(\d+)\s+项/.exec(out)
  if (m) return { pass: Number(m[1]), fail: Number(m[2]) }
  return null
}

/** 把输出压成「失败时才有用」的摘要：只留失败行 + 最后几行 */
function trimOutput(out, ok) {
  const lines = out.split(/\r?\n/).filter(Boolean)
  if (ok) return ''
  const bad = lines.filter(l => /✗|×|error|失败|Error|not found|Cannot find/i.test(l))
  const tail = lines.slice(-12)
  return [...new Set([...bad, '---', ...tail])].slice(0, 40).join('\n')
}

async function main() {
  const argv = process.argv.slice(2)
  const only = (() => { const i = argv.indexOf('--only'); return i >= 0 ? argv[i + 1] : null })()
  const fast = argv.includes('--fast')

  const list = CHECKS.filter(c => {
    if (fast && c.slow) return false
    if (only && !`${c.key} ${c.name}`.toLowerCase().includes(only.toLowerCase())) return false
    return true
  })

  console.log('')
  console.log(`${BOLD}潮汐音乐 · 全量回归${OFF}  ${DIM}${list.length} 项${OFF}`)
  console.log('═'.repeat(64))
  console.log('')

  const results = []
  const startedAll = Date.now()

  for (let i = 0; i < list.length; i++) {
    const c = list[i]
    const label = `[${i + 1}/${list.length}] ${c.name}`
    process.stdout.write(`${label} … `)
    const t0 = Date.now()
    let r
    try {
      r = c.run()
    } catch (e) {
      r = { ok: false, code: 1, out: '执行异常：' + (e?.message ?? e) }
    }
    const ms = Date.now() - t0
    const counts = parseCounts(r.out)
    const detail = counts
      ? `${counts.pass} 通过${counts.fail ? ` / ${counts.fail} 失败` : ''}`
      : (r.ok ? '通过' : '失败')
    console.log(`${r.ok ? GREEN + '✓' : RED + '✗'}${OFF} ${detail} ${DIM}(${ms}ms)${OFF}`)
    results.push({ ...c, ...r, ms, counts })
  }

  /* 总表 */
  console.log('')
  console.log('═'.repeat(64))
  console.log(`${BOLD}汇总${OFF}`)
  console.log('─'.repeat(64))

  let passItems = 0
  let totalAssertions = 0
  let failedAssertions = 0
  for (const r of results) {
    const badge = r.ok ? `${GREEN}通过${OFF}` : `${RED}失败${OFF}`
    const count = r.counts ? `${String(r.counts.pass).padStart(3)} 项` : '   —  '
    console.log(`  ${badge}  ${count}  ${r.name}`)
    if (r.ok) passItems++
    if (r.counts) {
      totalAssertions += r.counts.pass + r.counts.fail
      failedAssertions += r.counts.fail
    }
    if (!r.ok) {
      const t = trimOutput(r.out, false)
      if (t) {
        console.log(`${DIM}${t.split('\n').map(l => '      ' + l).join('\n')}${OFF}`)
      }
    }
  }

  console.log('─'.repeat(64))
  const allOk = passItems === results.length
  const secs = ((Date.now() - startedAll) / 1000).toFixed(1)
  if (allOk) {
    console.log(`${GREEN}${BOLD}全部通过 ✓${OFF}  ${passItems}/${results.length} 项` +
      (totalAssertions ? `，共 ${totalAssertions} 条断言` : '') + `  ${DIM}(${secs}s)${OFF}`)
  } else {
    console.log(`${RED}${BOLD}有失败${OFF}  ${passItems}/${results.length} 项通过` +
      (failedAssertions ? `，${failedAssertions} 条断言失败` : '') + `  ${DIM}(${secs}s)${OFF}`)
  }
  console.log('')
  process.exit(allOk ? 0 : 1)
}

void main()
