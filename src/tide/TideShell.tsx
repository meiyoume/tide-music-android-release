/**
 * 潮汐壳层（WebView 宿主）
 *
 * 把 `assets/tide/` 里那套纯 HTML/CSS/JS 界面装进 App，音频由内核原生的
 * track-player 播放，界面只负责显示与控制 —— 两边通过下面这条桥通信：
 *
 *   界面 → 原生：window.ReactNativeWebView.postMessage({id, cmd, args})
 *   原生 → 界面：injectJavaScript 调 window.TideNative.reply / .event
 *
 * 关于返回键：界面是单页应用、自己维护子页面栈，安卓返回键得先问界面能不能退。
 * 界面每次导航变化都会上报 canBack，这里据此决定「注入一次 TideGoBack」还是
 * 「交还给系统」（= 退出应用）。不这么做的话，在设置子页按返回会直接退出 App。
 */
import { useCallback, useEffect, useMemo, useRef } from 'react'
import { View, BackHandler, Platform, Linking } from 'react-native'
import { WebView, type WebViewMessageEvent } from 'react-native-webview'
import { createTideBridge } from './bridge'
import { getTideBootBackground } from './bootBg'
import { useStatusbarHeight } from '@/store/common/hook'

const ASSET_URI = 'file:///android_asset/tide/index.html'
/** 界面资源的前缀：只允许这个目录下的 file:// 在 WebView 内加载 */
const ASSET_PREFIX = 'file:///android_asset/tide/'

/** 放行规则：见下面 onShouldStartLoadWithRequest 的注释 */
export const isInternalUrl = (url: string) => {
  const u = String(url || '')
  if (!u) return true
  /* 只放行 about:blank：首帧空跳转要它，其它 about:* 没有在我们界面里出现的理由 */
  if (u === 'about:blank') return true
  /* 我们自己的界面资源（含 #hash 路由、带查询串）。
     额外拦路径穿越：`tide/../other.html` 和 `%2e%2e` 编码版都算越界 ——
     file:// 下 .. 能爬到 assets 之外，那正是我们不能放行的区域。 */
  if (u.startsWith(ASSET_PREFIX)) {
    const rest = u.slice(ASSET_PREFIX.length).toLowerCase()
    if (rest.includes('..') || rest.includes('%2e') || rest.includes('%2f')) return false
    return true
  }
  return false
}

/** 打开 WebView 调试（chrome://inspect）。排查界面问题时临时改 true 再打包。 */
const DEBUG_WEBVIEW = false

/**
 * 在页面脚本之前注入：控制台与未捕获异常转发到原生日志
 *
 * 没有这个，WebView 里的报错在 logcat 里完全看不见，排查只能靠猜。
 * 用法：adb logcat | findstr TideWeb
 *
 * 正式包只转发 warn / error / 未捕获异常：console.log 在播放期间是有节奏地
 * 往外打的（每首歌的进度节流日志、封面缓存命中…），每一条都要 JSON.stringify
 * 一次再 postMessage 一次，纯属白烧主线程和桥带宽。要查界面问题把
 * DEBUG_WEBVIEW 打开（或跑 dev 版）就能看到 log。
 *
 * 注意：这个字符串是在**原生侧拼好再注入**的，做不了运行期条件判断，
 * 所以由 TS 在打包时决定注入哪一版（见下面的 CONSOLE_BRIDGE 定义）。
 */
const CONSOLE_BRIDGE_VERBOSE = `
(function () {
  function send(level, args) {
    try {
      var parts = Array.prototype.map.call(args, function (a) {
        if (typeof a === 'string') return a;
        try { return JSON.stringify(a); } catch (e) { return String(a); }
      });
      window.ReactNativeWebView.postMessage(JSON.stringify({
        cmd: '__log', args: { level: level, msg: parts.join(' ') }
      }));
    } catch (e) {}
  }
  var log = console.log, err = console.error, warn = console.warn;
  console.log = function () { send('log', arguments); log.apply(console, arguments); };
  console.error = function () { send('error', arguments); err.apply(console, arguments); };
  window.addEventListener('unhandledrejection', function (e) {
    send('error', ['unhandled rejection: ' + (e.reason && e.reason.message || e.reason)]);
  });
})();
true;
`

/** 正式包版本：不转发 console.log，其它照旧（warn/error/onerror/unhandled） */
const CONSOLE_BRIDGE_QUIET = `
(function () {
  function send(level, args) {
    try {
      var parts = Array.prototype.map.call(args, function (a) {
        if (typeof a === 'string') return a;
        try { return JSON.stringify(a); } catch (e) { return String(a); }
      });
      window.ReactNativeWebView.postMessage(JSON.stringify({
        cmd: '__log', args: { level: level, msg: parts.join(' ') }
      }));
    } catch (e) {}
  }
  var err = console.error, warn = console.warn;
  console.error = function () { send('error', arguments); err.apply(console, arguments); };
  console.warn = function () { send('warn', arguments); warn.apply(console, arguments); };
  window.onerror = function (m, s, l, c) { send('error', [m + ' @' + l + ':' + c]); };
  window.addEventListener('unhandledrejection', function (e) {
    send('error', ['unhandled rejection: ' + (e.reason && e.reason.message || e.reason)]);
  });
})();
true;
`

/** 真机排查时把 DEBUG_WEBVIEW 改成 true，界面 console.log 就会进 logcat */
export const CONSOLE_BRIDGE = DEBUG_WEBVIEW ? CONSOLE_BRIDGE_VERBOSE : CONSOLE_BRIDGE_QUIET

interface TideShellProps {
  /**
   * 界面请求打开原生页面（设置 / 最近播放 / 本地音乐 / 下载管理 …）
   *
   * 这些页面内核里都已经有现成实现，没必要在 Web 界面里重做一遍。
   */
  onOpenNativePage?: (page: string) => void
}

export const TideShell = ({ onOpenNativePage }: TideShellProps) => {
  const topInset = useStatusbarHeight()
  const webRef = useRef<WebView>(null)
  const bridge = useMemo(() => createTideBridge(), [])
  /** WebView 画第一帧之前露出来的就是这层底色，所以它必须等于界面当前主题的底色 */
  const bootBg = useMemo(() => getTideBootBackground(), [])
  /** 界面 init 之前不推事件，否则注入会打在还没准备好的页面上 */
  const readyRef = useRef(false)
  /** 界面是否还有子页面可退（决定返回键行为） */
  const canBackRef = useRef(false)
  /** 记录导航开始时间，用来量「WebView 从开始加载到 onLoadEnd」花了多久 */
  const loadT0Ref = useRef(0)

  const inject = useCallback((js: string) => {
    webRef.current?.injectJavaScript(js)
  }, [])

  /** 内核事件 → 界面 */
  useEffect(() => {
    const emit = (event: string, payload: any) => {
      if (!readyRef.current) return
      inject(
        `window.TideNative && window.TideNative.event(${JSON.stringify(event)}, ${JSON.stringify(payload)}); true;`,
      )
    }
    return bridge.subscribe(emit)
  }, [bridge, inject])

  /** 返回键：先问界面，界面退不动才交给系统 */
  useEffect(() => {
    if (Platform.OS !== 'android') return
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      if (!canBackRef.current) return false
      inject('window.TideGoBack && window.TideGoBack(); true;')
      return true
    })
    return () => { sub.remove() }
  }, [inject])

  const handleMessage = useCallback((e: WebViewMessageEvent) => {
    let msg: any
    try {
      msg = JSON.parse(e.nativeEvent.data)
    } catch (err) {
      console.warn('[TideWeb] 收到无法解析的消息', e.nativeEvent.data)
      return
    }

    const { id, cmd, args } = msg ?? {}

    /* 界面的控制台输出 */
    if (cmd === '__log') {
      const level = args?.level ?? 'log'
      const line = `[TideWeb] ${args?.msg ?? ''}`
      if (level === 'error') console.warn(line)
      else console.log(line)
      return
    }

    /* 界面导航状态：只记不发 */
    if (cmd === 'navState') {
      canBackRef.current = !!args?.canBack
      return
    }

    /* 界面要求打开原生页面 */
    if (cmd === 'openNativePage') {
      const page = String(args?.page ?? '')
      if (page) onOpenNativePage?.(page)
      return
    }

    /*
     * 页面能发消息就说明它活着，事件通道立刻打开。
     *
     * 不能等 init 回执成功再开：回执是异步的，界面侧还有 20 秒超时；
     * 冷启动时 RN 的 JS 线程很忙，实测出现过一次 init 超时 ——
     * 那时如果还没开通道，之后所有事件（播放态 / 进度 / 歌词 / 榜单封面）
     * 都会被静默丢掉，界面看着能点、但永远不刷新，很难查。
     */
    if (cmd === 'init') {
      readyRef.current = true
      /*
       * 补发一次当前播放态。
       *
       * bridge.subscribe() 在挂载时就会同步 emit 一帧 player，但那时 readyRef 还是
       * false（页面脚本没跑到 init），那一帧会被上面的 emit() 直接丢掉 ——
       * 结果是「冷启动恢复上次播放」时，迷你条要等到下一次 playStateChanged 才出现，
       * 而暂停恢复的场景根本没有下一个事件，迷你条就一直空着。
       *
       * 这里不等 reply：init 的返回值里也带 player 快照，界面拿到后会自己画一次；
       * 两边写同一份数据（applyPlayer 是幂等的，靠 song key 做变更判定），
       * 重复一次没有副作用，但能覆盖「init 回执超时」那条路。
       */
      try {
        const snap = bridge.snapshot()
        if (snap) {
          inject(`window.TideNative && window.TideNative.event('player', ${JSON.stringify(snap)}); true;`)
        }
      } catch (err) {
        /* 内核还没就绪时取快照可能抛（本地库未加载），忽略即可：
           init 的返回值里同样带一份 snapshot，界面照样能画出来 */
        console.warn('[TideWeb] init 快照失败', err)
      }
    }

    /* 普通命令 */
    bridge.handle(cmd, args)
      .then(result => {
        if (!id) return
        inject(`window.TideNative && window.TideNative.reply(${JSON.stringify(id)}, true, ${JSON.stringify(result ?? {})}); true;`)
      })
      .catch((err: Error) => {
        console.warn(`[TideWeb] 命令 ${cmd} 失败: ${err?.message ?? err}`)
        if (!id) return
        inject(`window.TideNative && window.TideNative.reply(${JSON.stringify(id)}, false, ${JSON.stringify({ message: err?.message ?? String(err) })}); true;`)
      })
  }, [bridge, inject, onOpenNativePage])

  /** 把状态栏高度交给界面，让内容避开刘海/状态栏 */
  const injectInsets = useCallback((ref: WebView | null) => {
    ref?.injectJavaScript(
      `document.documentElement.style.setProperty('--safe-top', '${topInset}px'); true;`,
    )
  }, [topInset])

  /*
   * 高度后来才有值时补注入一次。
   * HomeScreen 现在已经提前到内核初始化之前挂载（见 src/app.ts），首次 render 时
   * `useStatusbarHeight` 可能还是 0；页面加载完（onLoadEnd）那次注入通常已经拿到真值，
   * 但内核慢的时候会晚于注入，界面就会顶到状态栏底下 —— 这里兜住。
   */
  useEffect(() => { injectInsets(webRef.current) }, [injectInsets])

  return (
    <View style={{ flex: 1, backgroundColor: bootBg }}>
      <WebView
        ref={webRef}
        source={{ uri: ASSET_URI }}
        originWhitelist={['*']}
        // 本地 assets 页面 + 外链封面图：这几个开关缺一个都会白屏或图片不显示
        allowFileAccess
        allowFileAccessFromFileURLs
        allowUniversalAccessFromFileURLs
        mixedContentMode="always"
        javaScriptEnabled
        domStorageEnabled
        // 主题/皮肤存在 localStorage，必须开；开了之后六套皮肤能跨启动记住
        thirdPartyCookiesEnabled={false}
        setSupportMultipleWindows={false}
        // 界面资源的缓存：**关掉**。实测开着（LOAD_DEFAULT）不会让冷启动更快
        // —— HomeScreen 到页面脚本之间反而从 ~700ms 涨到 ~860ms，因为 file://
        // 每次都要走缓存校验，而 200KB 脚本的编译只占页面自身 100ms 里的一小段。
        // 关掉还有个好处：升级 APK 后界面一定是新的，不会出现「旧的界面被缓存住」。
        cacheEnabled={false}
        cacheMode="LOAD_NO_CACHE"
        // 界面自己就是全屏滚动，不要 WebView 的橡皮筋回弹
        overScrollMode="never"
        bounces={false}
        showsVerticalScrollIndicator={false}
        showsHorizontalScrollIndicator={false}
        injectedJavaScriptBeforeContentLoaded={CONSOLE_BRIDGE}
        /*
         * 只让「我们自己的界面」在 WebView 里跑。
         *
         * 上面开了 allowUniversalAccessFromFileURLs（file:// 页面能跨域抓任意
         * URL，见 styles/封面图那条），如果外部网页能在这个 WebView 里打开，
         * 它就能拿到 window.ReactNativeWebView 这条桥 —— 等于把整个内核命令表
         * （播放、下载、导入音源、打开原生设置）交给它。所以 http/https 一律
         * 拦下来，改交系统浏览器。
         *
         * 放行：about:*（首帧空跳转）、data:（内联图）、file:///android_asset/tide/
         */
        onShouldStartLoadWithRequest={req => {
          const url = req.url
          if (isInternalUrl(url)) return true
          if (/^https?:\/\//i.test(url)) {
            Linking.openURL(url).catch(err => {
              console.warn('[TideWeb] 打不开外部链接', url, err?.message ?? err)
            })
          } else {
            console.warn('[TideWeb] 已拦截非界面跳转', url)
          }
          return false
        }}
        onLoadStart={() => {
          loadT0Ref.current = Date.now()
          console.log('[TideWeb] loadStart')
        }}
        onLoadEnd={() => {
          console.log(`[TideWeb] loadEnd +${Date.now() - loadT0Ref.current}ms`)
          injectInsets(webRef.current)
        }}
        onMessage={handleMessage}
        onError={e => {
          console.warn('[TideWeb] 加载出错', JSON.stringify(e.nativeEvent))
        }}
        onHttpError={e => {
          console.warn('[TideWeb] HTTP 错误', JSON.stringify(e.nativeEvent))
        }}
        style={{ flex: 1, backgroundColor: 'transparent' }}
        containerStyle={{ flex: 1, backgroundColor: 'transparent' }}
        // 关闭长按选中，避免音乐界面里误触出文本选择菜单
        textInteractionEnabled={false}
        {...(DEBUG_WEBVIEW ? { webviewDebuggingEnabled: true } : {})}
      />
    </View>
  )
}
