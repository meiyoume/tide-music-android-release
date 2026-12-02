import { downloadFile, stopDownload, temporaryDirectoryPath, hash, stat, unlink } from '@/utils/fs'
import { installApk } from '@/utils/nativeModules/utils'
import { APP_PROVIDER_NAME } from '@/config/constant'
import { Linking, NativeModules } from 'react-native'
import { verifyManifestSignature } from '@/utils/manifestSig'

/**
 * 应用内更新：一切由**可配置的 manifest** 驱动（2026-11-18，照搬新闻配音重构那套）。
 *
 *   manifest = version.json，放在本仓库 main 根目录：
 *     { version, notes, history:[{version,notes}],
 *       apk: { phone:{url,mirrors,sha256,size}, tablet:{...} } }
 *
 *   App 里只写死 manifest 的地址（走 ghproxy 多镜像），**下载地址全在 manifest 里**。
 *   好处：以后换任何下载源（国内 CDN 也好、换仓库也好）只改 version.json，
 *   不用重新打包发版 —— 老用户照样能更新到新地址。
 *
 *   manifest 地址多镜像：ghproxy.net → gh-proxy.com → raw 直连（国内 raw 常被墙）。
 *   APK 下载地址也多镜像：按 manifest 的 url → mirrors 逐个试，
 *   每个都校验 size + sha256（防半包、防镜像篡改），全失败才报错。
 *
 *   manifest 拉不到时回退到 GitHub Releases API（老链路），保证不会因为
 *   version.json 一时抽风就完全检查不了更新。
 *
 * 上游原来拿 package.json 的 author/name 去对 `lyswhut/lx-music-mobile`，
 * 版本号永远落后、下载到的还是原版洛雪 APK —— 这是移植早期关掉启动检查的原因。
 * 现在指向自己的仓库，这条链才成立。
 */
const REPO_OWNER = 'meiyoume'
const REPO_NAME = 'tide-music-android-release'
const RELEASES_API = `https://api.github.com/repos/${REPO_OWNER}/${REPO_NAME}/releases?per_page=20`
/** 更新弹窗「手动下载」打开的页 */
export const RELEASE_PAGE = `https://github.com/${REPO_OWNER}/${REPO_NAME}/releases`

const RAW_MANIFEST = `https://raw.githubusercontent.com/${REPO_OWNER}/${REPO_NAME}/main/version.json`
/**
 * manifest 本身的镜像（**全部并发抢**，不是依次试）。
 *
 * 2026-11-20 真机「检查失败」事件：手机走 4G 时 raw / ghproxy / gh-proxy / api.github.com
 * 这一整个 GitHub 系全被挡，三个 manifest 源和 Releases API 回退同时死光。
 * 原来还是**串行**试，一个被黑洞的源要等 OS 连接超时（可能是分钟级），加上没有
 * 请求超时，用户看到的就是卡半天然后「检查失败」。
 *
 * 现在：jsDelivr（国内一般可达）+ ghproxy 系 + raw 直连一起发，单源 8 秒砍断，
 * 谁先回不重要 —— 收集完所有成功响应后**取版本号最高的**，这样某个 CDN 缓存
 * 了旧版也不会把用户按在旧版本上。
 */
const JSDELIVR_PATH = `/gh/${REPO_OWNER}/${REPO_NAME}@main/version.json`
const MANIFEST_URLS = [
  'https://fastly.jsdelivr.net' + JSDELIVR_PATH,
  'https://gcore.jsdelivr.net' + JSDELIVR_PATH,
  'https://cdn.jsdelivr.net' + JSDELIVR_PATH,
  'https://ghproxy.net/' + RAW_MANIFEST,
  'https://gh-proxy.com/' + RAW_MANIFEST,
  'https://ghfast.top/' + RAW_MANIFEST,
  RAW_MANIFEST,
]
/** manifest / API 单源超时：被墙的源要立刻放弃，不能拖着整个检查 */
const FETCH_TIMEOUT = 8000

const stripV = version => String(version ?? '').trim().replace(/^v/i, '')
/** 平板 flavor 的 applicationId 以 `.tablet` 结尾（见 android/app/build.gradle） */
const isTabletForm = () => String(NativeModules?.UtilsModule?.appId ?? '').endsWith('.tablet')

let manifestCache = null
let manifestCacheAt = 0
const MANIFEST_TTL = 10 * 60 * 1000
let releaseCache = null

/**
 * 带超时的 JSON 请求。RN 的 fetch 本身没有默认超时（XHR timeout=0），
 * 连一个被黑洞的地址能挂到系统 TCP 超时；测速/检查更新都必须自己掐表。
 */
const fetchJson = async(url, timeout = FETCH_TIMEOUT) => {
  const ctrl = typeof AbortController === 'undefined' ? null : new AbortController()
  const timer = ctrl ? setTimeout(() => { try { ctrl.abort() } catch { /* ignore */ } }, timeout) : null
  try {
    const res = await fetch(url, {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'TideMusic-Android' },
      ...(ctrl ? { signal: ctrl.signal } : {}),
    })
    if (!res.ok) throw new Error('HTTP ' + res.status)
    return await res.json()
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/** 版本号比较（1.10.0 > 1.9.99），用于在多个 manifest 响应里挑最新的那份 */
const cmpVersion = (a, b) => {
  const pa = stripV(a).split('.').map(n => parseInt(n, 10) || 0)
  const pb = stripV(b).split('.').map(n => parseInt(n, 10) || 0)
  const len = Math.max(pa.length, pb.length)
  for (let i = 0; i < len; i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0)
    if (d) return d
  }
  return 0
}

const fetchManifest = async() => {
  if (manifestCache && Date.now() - manifestCacheAt < MANIFEST_TTL) return manifestCache
  // 破 CDN 缓存：raw / ghproxy 会按路径缓存 version.json，不改 URL 的话
  // 「换源只改 json」发上去后老用户可能几小时都拿不到新内容（真实踩过）。
  const bust = 't=' + Date.now()
  const urls = MANIFEST_URLS.map(base => base + (base.includes('?') ? '&' : '?') + bust)
  // 全部并发，单源 8 秒；失败的只记日志，不阻塞任何人
  const results = await Promise.all(urls.map(async url => {
    try {
      return { url, data: await fetchJson(url) }
    } catch (err) {
      console.log('[update] manifest 源失败：', url, err?.message ?? err)
      return { url, err }
    }
  }))
  /* 先过结构检查，再过签名检查。
   *
   * 顺序很重要：签名检查放在「取版本号最高」**之前**。否则一个被劫持的代理
   * 返回「9.9.9 + 配套恶意 apk + 对应 sha256」，会先靠版本号赢下排序，再去
   * 验签就已经晚了（客户端已经决定用它的下载地址）。 */
  const shaped = results.filter(r => r.data && typeof r.data === 'object' && r.data.version)
  const valid = []
  for (const r of shaped) {
    if (verifyManifestSignature(r.data)) {
      valid.push(r)
    } else {
      console.log('[update] manifest 验签失败，已丢弃：' + r.url)
    }
  }
  if (!valid.length) {
    /* 所有源都没签名/签名不对：抛错让上层回退 Releases API。
       发版忘了签名时老用户还能更新（降级可用），而不是彻底卡住。 */
    throw results.find(r => r.err)?.err
      ?? new Error(shaped.length ? 'manifest 全部验签失败' : 'manifest 全部源失败')
  }
  // 取版本号最高的一份：防止某个 CDN 还缓存着旧 manifest
  valid.sort((a, b) => cmpVersion(b.data.version, a.data.version))
  console.log('[update] manifest 命中：', valid[0].url, valid[0].data.version, `(${valid.length}/${urls.length} 源通过验签)`)
  manifestCache = valid[0].data
  manifestCacheAt = Date.now()
  return manifestCache
}

const fetchReleases = async() => {
  const list = await fetchJson(RELEASES_API)
  if (!Array.isArray(list) || !list.length) throw new Error('empty release list')
  return list.filter(release => release && !release.draft && !release.prerelease)
}

export const getVersionInfo = async() => {
  // 首选 manifest
  try {
    const m = await fetchManifest()
    releaseCache = null
    return {
      version: stripV(m.version),
      desc: String(m.notes ?? ''),
      history: (Array.isArray(m.history) ? m.history : []).map(h => ({
        version: stripV(h.version),
        desc: String(h.notes ?? h.desc ?? ''),
      })),
    }
  } catch (manifestErr) {
    console.log('[update] manifest 不可用，回退 Releases API：', manifestErr?.message ?? manifestErr)
  }
  // 回退：GitHub Releases API
  const list = await fetchReleases()
  releaseCache = list
  const latest = list[0]
  return {
    version: stripV(latest.tag_name),
    desc: String(latest.body ?? ''),
    history: list.slice(1, 9).map(release => ({
      version: stripV(release.tag_name),
      desc: String(release.body ?? ''),
    })),
  }
}

/** 候选下载地址：manifest 的 url → mirrors（去重）；manifest 不可用时回退 GitHub 规则 */
const buildCandidateUrls = (apkConfig, version, wantPad) => {
  const fileName = wantPad
    ? `TideMusic-Pad-v${version}-arm64.apk`
    : `TideMusic-v${version}-arm64.apk`
  const official = `https://github.com/${REPO_OWNER}/${REPO_NAME}/releases/download/v${version}/${fileName}`
  let urls = []
  if (apkConfig && typeof apkConfig === 'object') {
    urls = [apkConfig.url, ...(Array.isArray(apkConfig.mirrors) ? apkConfig.mirrors : [])]
      .filter(u => typeof u === 'string' && /^https?:\/\//i.test(u))
  }
  if (!urls.length) {
    // 回退：从缓存的 release 里找官方 asset，再挂公共镜像
    const list = releaseCache ?? []
    const release = list.find(item => stripV(item.tag_name) === version) ?? list[0]
    const asset = (Array.isArray(release?.assets) ? release.assets : []).find(item => {
      const name = String(item.name ?? '')
      return /\.apk$/i.test(name) && (wantPad ? /pad/i.test(name) : !/pad/i.test(name))
    })
    urls = [asset?.browser_download_url ?? official,
      'https://ghproxy.net/' + official,
      'https://gh-proxy.com/' + official]
  }
  return urls.filter((u, i, arr) => arr.indexOf(u) === i)
}

/**
 * 测速：对一个源下一个小 Range 段（最多 probeBytes），量出字节/秒。
 * 目的不是下完，而是**在真正下载前把最快的源排到前面** ——
 * 国内到 GitHub 官方可能只有 100KB/s，而某个 ghproxy 反而有 1MB/s，
 * 顺序试的话用户就卡在第一个慢源上（真机实测过 158KB/s 下 14MB 要多分钟）。
 * 测够 probeBytes 或到 probeMs 就停，取 bytes/elapsed 当速度。
 *
 * 2026-12-02：**必须验状态码**。ghproxy 一类的源在 404/502 时也会吐一坨 HTML
 * 错误页，只要字节往下走就会被测成「最快」，然后正式下载拿到 HTML 去 installApk。
 * 只接受 200 / 206；其它一律 0 分。
 */
const probeSpeed = (url, probeBytes = 300 * 1024, probeMs = 5000, index = 0) => new Promise((resolve) => {
  // 每个源独立文件：并发写同一个路径会互相覆盖，测速就不准了
  const probePath = temporaryDirectoryPath + '/tide-probe-' + index + '.tmp'
  let jobId = null
  let startedAt = 0
  let bytes = 0
  let settled = false
  let badStatus = 0
  const finish = () => {
    if (settled) return
    settled = true
    clearTimeout(timer)
    try { if (jobId != null) stopDownload(jobId) } catch { /* ignore */ }
    /* 探针文件一律清掉：并发测速会攒下 4 个 128KB 的临时文件，
       不删的话每次点更新都在缓存目录里积一份垃圾 */
    unlink(probePath).catch(() => {})
    if (badStatus) {
      resolve(0)
      return
    }
    const elapsed = Date.now() - startedAt
    resolve(startedAt && elapsed > 0 ? bytes / elapsed * 1000 : 0)
  }
  const timer = setTimeout(finish, probeMs)
  let dl
  try {
    dl = downloadFile(url, probePath, {
      headers: { Range: 'bytes=0-' + (probeBytes - 1) },
      progressInterval: 200,
      connectionTimeout: 8000,
      readTimeout: 10000,
      begin({ statusCode }) {
        /* 404/502 的 HTML 错误页也会「下得很快」，必须当场否掉 */
        if (statusCode !== 200 && statusCode !== 206) badStatus = statusCode || -1
        startedAt = Date.now()
        if (badStatus) finish()
      },
      progress({ bytesWritten }) {
        bytes = bytesWritten
        if (badStatus) return
        if (bytes >= probeBytes) finish()
      },
    })
  } catch {
    finish()
    return
  }
  jobId = dl.jobId
  dl.promise.catch(() => {}).then(finish)
})

/**
 * 下载单个源，落盘后校验 size + sha256。
 *
 * 看门狗（2026-12-02 重做）：原来的「15 秒字节没涨就掐」有两个漏：
 *   a. 只懂「完全不动」，不懂「动得极慢」—— 实测 gh-proxy 稳定 5~10KB/s，
 *      字节一直在涨，14MB 要下二十多分钟，用户以为卡死；
 *   b. 掐掉以后依赖 stopDownload 触发 dl.promise 结束，某些机型不触发，
 *      整个下载就永久挂在那里。
 * 现在分两阶段，**看门狗自己 reject**，不指望底层回调：
 *   阶段 A 首字节：12 秒还没开始下 → 掐掉。
 *   阶段 B 传输中：
 *     · 距上次字节增长 > 12 秒（有备用源）/ 25 秒（最后一个源）→ 掐掉；
 *     · 有备用源时，首字节之后 15 秒起算最近 15 秒滑动窗口均速，
 *       < 35KB/s 就掐掉换源（最后一个源不掐，慢也让它下完）。
 * 另外 begin 里校验 HTTP 状态码：非 2xx 直接 reject，绝不能把 HTML 错误页
 * 当安装包交给 installApk（回退路径没有 sha256，只能靠这个兜）。
 */
const downloadOne = (url, savePath, expected, onDownload, opts = {}) => new Promise((resolve, reject) => {
  const hasFallback = !!opts.hasFallback
  const STALL_MS = hasFallback ? 12000 : 25000
  const SLOW_AFTER_MS = 15000
  const SLOW_WINDOW_MS = 15000
  const SLOW_MIN_BPS = 35 * 1024

  let settled = false
  let jobId = null
  let startedAt = Date.now()
  let firstByteAt = 0
  let lastGrowAt = Date.now()
  let lastBytes = 0
  /** 采样点：{ at, bytes }，只留最近 SLOW_WINDOW_MS + 一点余量 */
  const samples = []
  let watchdog = null

  const cleanup = () => {
    if (watchdog) { clearInterval(watchdog); watchdog = null }
    try { if (jobId != null) stopDownload(jobId) } catch { /* ignore */ }
  }
  const fail = (msg) => {
    if (settled) return
    settled = true
    cleanup()
    reject(new Error(msg))
  }
  const succeed = () => {
    if (settled) return
    settled = true
    cleanup()
    resolve()
  }

  watchdog = setInterval(() => {
    if (settled) return
    const now = Date.now()
    /* 阶段 A：还没收到任何字节 */
    if (!firstByteAt) {
      if (now - startedAt > 12000) fail('连接下载源超时')
      return
    }
    /* 阶段 B：字节停滞 */
    if (now - lastGrowAt > STALL_MS) {
      fail(hasFallback ? '下载停滞，切换下一个源' : '下载停滞')
      return
    }
    /* 阶段 B：滑动窗口均速（只在有备用源时掐） */
    if (!hasFallback || now - firstByteAt < SLOW_AFTER_MS) return
    const from = now - SLOW_WINDOW_MS
    let baseIdx = -1
    for (let i = samples.length - 1; i >= 0; i--) {
      if (samples[i].at <= from) { baseIdx = i; break }
    }
    if (baseIdx < 0) return
    const span = now - samples[baseIdx].at
    if (span < SLOW_WINDOW_MS * 0.8) return // 窗口样本还不够
    const delta = lastBytes - samples[baseIdx].bytes
    const bps = span > 0 ? delta / span * 1000 : 0
    if (bps < SLOW_MIN_BPS) {
      fail('下载源过慢，切换下一个源（' + Math.round(bps / 1024) + 'KB/s）')
    }
  }, 3000)

  let dl
  try {
    dl = downloadFile(url, savePath, {
      progressInterval: 500,
      connectionTimeout: 10000,
      readTimeout: 20000,
      begin({ statusCode, contentLength }) {
        startedAt = Date.now()
        lastGrowAt = startedAt
        samples.push({ at: startedAt, bytes: 0 })
        if (!(statusCode >= 200 && statusCode < 300)) {
          fail('下载源返回 HTTP ' + statusCode)
          return
        }
        onDownload(contentLength, 0)
      },
      progress({ contentLength, bytesWritten }) {
        const now = Date.now()
        if (!firstByteAt && bytesWritten > 0) firstByteAt = now
        if (bytesWritten > lastBytes) {
          lastBytes = bytesWritten
          lastGrowAt = now
          samples.push({ at: now, bytes: bytesWritten })
          const cut = now - SLOW_WINDOW_MS * 2
          while (samples.length > 2 && samples[0].at < cut) samples.shift()
        }
        onDownload(contentLength, bytesWritten)
      },
    })
  } catch (err) {
    fail(err?.message ?? String(err))
    return
  }
  jobId = dl.jobId
  downloadJobId = jobId
  dl.promise.then(async() => {
    if (settled) return
    const st = await stat(savePath)
    if (!st?.isFile || !st.size) throw new Error('下载文件为空')
    if (expected.size && st.size !== expected.size) {
      throw new Error(`文件大小不符：${st.size} ≠ ${expected.size}`)
    }
    if (expected.sha256) {
      const actual = String(await hash(savePath, 'sha256') ?? '').toLowerCase()
      if (actual !== expected.sha256.toLowerCase()) {
        throw new Error('校验失败：内容与官方发布不一致，已丢弃')
      }
    }
    succeed()
  }).catch(err => fail(err?.message ?? String(err)))
})

let downloadJobId = null
/* 默认进度回调。参数必须声明出来：TS 会按它推断 downloadNewVersion 的签名，
   写成 () => {} 的话调用方传 (total, current) => void 会报
   "Target signature provides too few arguments"（core/version.ts:77）。
   实现体留空即可 —— 未使用参数由 eslint 的 args:none 规则放行。 */
const noop = (total, current) => {}
let apkSavePath

/**
 * 坏源冷却表：url → 解冻时间戳。
 *
 * 只在内存里（进程重启就清空）—— 这不影响正确性，只是「本次会话别再浪费
 * 15 秒去试那个已知会卡死的源」。冷却中的源**压到队尾而不是删掉**：
 * 万一所有源都进了冷却，还能靠它们兜底。
 */
const BAD_SOURCE_COOLDOWN_MS = 30 * 60 * 1000
const badSources = new Map()
const markBadSource = (url) => { badSources.set(url, Date.now() + BAD_SOURCE_COOLDOWN_MS) }
const isBadSource = (url) => {
  const until = badSources.get(url)
  if (!until) return false
  if (Date.now() > until) { badSources.delete(url); return false }
  return true
}

/** 校验本地已有的包是否可用：size / sha256 至少要有一项，且每一项都要过 */
const verifyLocalApk = async(savePath, expected) => {
  if (!expected.size && !expected.sha256) return false // 回退路径无校验依据：不复用
  const st = await stat(savePath).catch(() => null)
  if (!st?.isFile || !st.size) return false
  if (expected.size && st.size !== expected.size) return false
  if (expected.sha256) {
    const actual = String(await hash(savePath, 'sha256') ?? '').toLowerCase()
    if (actual !== expected.sha256.toLowerCase()) return false
  }
  return true
}

export const downloadNewVersion = async(version, onDownload = noop) => {
  const target = stripV(version)
  const wantPad = isTabletForm()

  // 下载地址优先从 manifest 取；manifest 不可用就回退 GitHub API
  let apkConfig = null
  try {
    const m = await fetchManifest()
    /* manifest 里的版本必须就是我们要下的那个：过期缓存/某个 CDN 落后一版时，
       会出现「URL 是 1.9.41、sha256 是 1.9.42」这种错配，下载必然校验失败。 */
    if (m && stripV(m.version) === target) {
      apkConfig = m?.apk?.[wantPad ? 'tablet' : 'phone'] ?? null
    } else if (m) {
      console.log('[update] manifest 版本与目标不一致，忽略其 apk 配置：', m.version, '≠', target)
    }
  } catch { /* 回退到 buildCandidateUrls 里的 GitHub 规则 */ }

  const expected = {
    size: Number(apkConfig?.size ?? 0) || null,
    sha256: String(apkConfig?.sha256 ?? '').replace(/^sha256:/i, '').trim().toLowerCase() || null,
  }
  const urls = buildCandidateUrls(apkConfig, target, wantPad)
  const savePath = temporaryDirectoryPath + (wantPad ? '/tide-music-pad.apk' : '/tide-music.apk')

  /* 本地已有完整校验过的包（上次下完但没装上/装到一半退出）：直接复用，
     省一次 14MB 流量和几分钟等待。 */
  if (await verifyLocalApk(savePath, expected)) {
    console.log('[update] 本地已有校验通过的安装包，跳过下载')
    apkSavePath = savePath
    onDownload(expected.size || 0, expected.size || 0)
    return
  }

  // 测速择优：并发给每个源下一个 128KB 探针，按速度从快到慢排。
  // 只有一个源就别浪费时间探；某个源探测返回 0 速度（不可达）会排到最后。
  // 为什么是 2.5 秒：探针只是给源排序，5 秒会让「点更新后到第一字节」多等一倍，
  // 真机反馈这段时间看着像没反应（1.9.42）。
  let ordered = urls
  if (urls.length > 1) {
    const scored = await Promise.all(urls.map(async(url, index) => ({ url, speed: await probeSpeed(url, 128 * 1024, 2500, index) })))
    /* 冷却中的源压到队尾兜底：先按「是否冷却」分组，组内再按速度排。
       不直接删——万一全部冷却了还得靠它们。 */
    ordered = scored
      .sort((a, b) => {
        const ca = isBadSource(a.url) ? 1 : 0
        const cb = isBadSource(b.url) ? 1 : 0
        if (ca !== cb) return ca - cb
        return b.speed - a.speed
      })
      .map(x => x.url)
    console.log('[update] 源测速：', scored.map(x =>
      `${x.speed ? Math.round(x.speed / 1024) + 'KB/s' : '不可达'}${isBadSource(x.url) ? '(冷却)' : ''} ${x.url.slice(0, 60)}`,
    ).join(' | '))
  }

  let lastErr = null
  for (let i = 0; i < ordered.length; i++) {
    const url = ordered[i]
    const hasFallback = i < ordered.length - 1
    try {
      try { await unlink(savePath) } catch { /* 残文件，忽略 */ }
      await downloadOne(url, savePath, expected, onDownload, { hasFallback })
      apkSavePath = savePath
      /* 只负责下载 + 校验；调起安装由调用方（core/version.ts）单独做，
         这样「没授安装权限/用户取消安装」不会被当成下载失败而重下整包。 */
      return
    } catch (err) {
      lastErr = err
      markBadSource(url)
      console.log('[update] 下载失败，换下一个源：', url, err?.message ?? err)
      try { stopDownload(downloadJobId) } catch { /* ignore */ }
      try { await unlink(savePath) } catch { /* ignore */ }
      /* 切源时把弹窗进度打回「正在连接下载源」，否则会停在上一个失败源的百分比 */
      if (hasFallback) onDownload(0, 0)
    }
  }
  throw lastErr ?? new Error('所有下载源均失败')
}

export const updateApp = async() => {
  if (!apkSavePath) throw new Error('apk Save Path is null')
  await installApk(apkSavePath, APP_PROVIDER_NAME)
}

/** 更新弹窗的「手动下载」兜底：系统浏览器打开 Release 页 */
export const openReleasePage = () => Linking.openURL(RELEASE_PAGE)
