import { compareVer } from '@/utils'
import { downloadNewVersion, getVersionInfo, updateApp } from '@/utils/version'
import versionActions from '@/store/version/action'
import versionState, { type InitState } from '@/store/version/state'
import { getIgnoreVersion, getIgnoreVersionFailTipTime, saveIgnoreVersion, saveIgnoreVersionFailTipTime } from '@/utils/data'
import { showVersionModal } from '@/navigation'
import { Navigation } from 'react-native-navigation'
import { toast } from '@/utils/tools'

export const showModal = () => {
  if (versionState.showModal) return
  versionActions.setVisibleModal(true)
  showVersionModal()
}

export const hideModal = (componentId: string) => {
  if (!versionState.showModal) return
  versionActions.setVisibleModal(false)
  void Navigation.dismissOverlay(componentId)
}

export const checkUpdate = async() => {
  versionActions.setVersionInfo({ status: 'checking' })
  let versionInfo: InitState['versionInfo'] = { ...versionState.versionInfo }
  try {
    const { version, desc, history } = await getVersionInfo()
    versionInfo.newVersion = {
      version,
      desc,
      history,
    }
  } catch (err) {
    versionInfo.newVersion = {
      version: '0.0.0',
      desc: '',
      history: [],
    }
  }
  // const versionInfo = {
  //   version: '1.9.0',
  //   desc: '- 更新xxx\n- 修复xxx123的萨达修复xxx123的萨达修复xxx123的萨达修复xxx123的萨达修复xxx123的萨达',
  //   history: [{ version: '1.8.0', desc: '- 更新xxx22\n- 修复xxx22' }, { version: '1.7.0', desc: '- 更新xxx22\n- 修复xxx22' }],
  // }
  if (versionInfo.newVersion.version == '0.0.0') {
    versionInfo.isUnknown = true
    versionInfo.isLatest = false
    versionInfo.status = 'error'
  } else {
    versionInfo.status = 'idle'
    versionInfo.isUnknown = false
    /* 必须**显式赋值**，不能只在「是最新」时写 true：
       versionInfo 是从 store 里浅拷贝出来的，用户先查过一次（当时已是最新）
       之后进程不重启，期间发了新版再点「检查更新」，isLatest 会一直粘在 true，
       永远提示「已是最新」。 */
    versionInfo.isLatest = compareVer(versionInfo.version, versionInfo.newVersion.version) != -1
  }

  versionActions.setVersionInfo(versionInfo)

  if (!versionInfo.isLatest) {
    if (versionInfo.isUnknown) {
      const time = await getIgnoreVersionFailTipTime()
      if (Date.now() - time < 7 * 86400000) return versionInfo
      saveIgnoreVersionFailTipTime(Date.now())
      toast(global.i18n.t('version_tip_unknown'))
    } else if (versionInfo.newVersion.version != await getIgnoreVersion()) {
      showModal()
    }
  }
  /* 调用方（潮汐界面的「检查更新」）要据此显示「已是最新 / 新版本 vX」 */
  return versionInfo
  // console.log(compareVer(process.versions.app, versionInfo.version))
  // console.log(process.versions.app, versionInfo.version)
}

export const downloadUpdate = () => {
  /* 防重入：弹窗上那个「更新/后台下载」按钮被连点时，会起两条下载把同一个
     临时文件互相覆盖 —— 必然校验失败，还会把已经 90% 的进度打回 0。 */
  if (versionState.versionInfo.status === 'downloading') return
  versionActions.setVersionInfo({ status: 'downloading' })
  versionActions.setProgress({ total: 0, current: 0 })

  downloadNewVersion(versionState.versionInfo.newVersion!.version, (total: number, current: number) => {
    // console.log(total, current)
    versionActions.setProgress({ total, current })
  }).then(() => {
    /* 下载 + 校验已经完成，先落 'downloaded' —— 这一步之后即使调起安装失败，
       包也还在原地，用户再点「安装」直接 updateApp()，不该重下 14MB。 */
    versionActions.setVersionInfo({ status: 'downloaded' })
    updateApp().catch((err: Error) => {
      /* 没授「安装未知应用」权限、或用户在系统安装页点了取消，都会走到这里。
         包已经校验过了，状态保持 'downloaded'：用户再点弹窗的确认按钮会直接
         updateApp()，不重下。这里只提示一句，不翻状态。 */
      console.log('[update] 调起安装失败：', err?.message ?? err)
      toast(global.i18n.t('version_tip_install_failed'))
    })
  }).catch((err: Error) => {
    console.log('[update] 下载失败：', err?.message ?? err)
    versionActions.setVersionInfo({ status: 'error' })
  })
}


export const setIgnoreVersion = (version: InitState['ignoreVersion']) => {
  versionActions.setIgnoreVersion(version)
  saveIgnoreVersion(version)
}
