// 应用菜单：文字跟随 WebUI 设置里的语言（zh-CN / en / ja / ko），与 web/src/locales 的四种语言一致。
// 菜单项都显式写 label：Electron 的 role 默认文案跟随系统语言，不跟随 WebUI。

import { app, Menu, shell } from 'electron'

const NAME = 'Catbus'
const REPO = 'https://github.com/cv-cat/catbus'

const STRINGS = {
  'zh-CN': {
    about: `关于 ${NAME}`, settings: '设置…', services: '服务', hide: `隐藏 ${NAME}`, hideOthers: '隐藏其他',
    unhide: '全部显示', quit: `退出 ${NAME}`, file: '文件', close: '关闭窗口',
    edit: '编辑', undo: '撤销', redo: '重做', cut: '剪切', copy: '拷贝', paste: '粘贴', selectAll: '全选',
    view: '显示', reload: '重新加载', devtools: '开发者工具', resetZoom: '实际大小', zoomIn: '放大', zoomOut: '缩小',
    fullscreen: '进入全屏幕', window: '窗口', minimize: '最小化', zoom: '缩放', front: '前置全部窗口',
    help: '帮助', docs: `${NAME} 使用文档`, issue: '报告问题',
    // context menu
    ctxCut: '剪切', ctxCopy: '拷贝', ctxPaste: '粘贴', ctxSelectAll: '全选', ctxCopyLink: '拷贝链接',
  },
  en: {
    about: `About ${NAME}`, settings: 'Settings…', services: 'Services', hide: `Hide ${NAME}`, hideOthers: 'Hide Others',
    unhide: 'Show All', quit: `Quit ${NAME}`, file: 'File', close: 'Close Window',
    edit: 'Edit', undo: 'Undo', redo: 'Redo', cut: 'Cut', copy: 'Copy', paste: 'Paste', selectAll: 'Select All',
    view: 'View', reload: 'Reload', devtools: 'Developer Tools', resetZoom: 'Actual Size', zoomIn: 'Zoom In', zoomOut: 'Zoom Out',
    fullscreen: 'Toggle Full Screen', window: 'Window', minimize: 'Minimize', zoom: 'Zoom', front: 'Bring All to Front',
    help: 'Help', docs: `${NAME} Documentation`, issue: 'Report an Issue',
    // context menu
    ctxCut: 'Cut', ctxCopy: 'Copy', ctxPaste: 'Paste', ctxSelectAll: 'Select All', ctxCopyLink: 'Copy Link',
  },
  ja: {
    about: `${NAME} について`, settings: '設定…', services: 'サービス', hide: `${NAME} を隠す`, hideOthers: 'ほかを隠す',
    unhide: 'すべてを表示', quit: `${NAME} を終了`, file: 'ファイル', close: 'ウインドウを閉じる',
    edit: '編集', undo: '取り消す', redo: 'やり直す', cut: 'カット', copy: 'コピー', paste: 'ペースト', selectAll: 'すべてを選択',
    view: '表示', reload: '再読み込み', devtools: 'デベロッパツール', resetZoom: '実際のサイズ', zoomIn: '拡大', zoomOut: '縮小',
    fullscreen: 'フルスクリーンにする', window: 'ウインドウ', minimize: 'しまう', zoom: '拡大/縮小', front: 'すべてを手前に移動',
    help: 'ヘルプ', docs: `${NAME} のドキュメント`, issue: '問題を報告',
    // context menu
    ctxCut: 'カット', ctxCopy: 'コピー', ctxPaste: 'ペースト', ctxSelectAll: 'すべてを選択', ctxCopyLink: 'リンクをコピー',
  },
  ko: {
    about: `${NAME}에 관하여`, settings: '설정…', services: '서비스', hide: `${NAME} 가리기`, hideOthers: '기타 가리기',
    unhide: '모두 보기', quit: `${NAME} 종료`, file: '파일', close: '윈도우 닫기',
    edit: '편집', undo: '실행 취소', redo: '실행 복귀', cut: '오려두기', copy: '복사하기', paste: '붙여넣기', selectAll: '모두 선택',
    view: '보기', reload: '새로 고침', devtools: '개발자 도구', resetZoom: '실제 크기', zoomIn: '확대', zoomOut: '축소',
    fullscreen: '전체 화면 전환', window: '윈도우', minimize: '최소화', zoom: '확대/축소', front: '모두 앞으로 가져오기',
    help: '도움말', docs: `${NAME} 문서`, issue: '문제 신고',
    // context menu
    ctxCut: '오려두기', ctxCopy: '복사하기', ctxPaste: '붙여넣기', ctxSelectAll: '모두 선택', ctxCopyLink: '링크 복사',
  },
}

/** 与 WebUI 的规则一致：主语言相同即算匹配，zh-* 都归到 zh-CN，都不匹配时用英语 */
export function pickLocale(tag) {
  const t = String(tag || '').toLowerCase()
  if (t.startsWith('zh')) return 'zh-CN'
  if (t.startsWith('ja')) return 'ja'
  if (t.startsWith('ko')) return 'ko'
  return 'en'
}

/** 返回指定语言的 context-menu 标签 */
export function contextMenuLabels(locale) {
  const s = STRINGS[locale] ?? STRINGS.en
  return { cut: s.ctxCut, copy: s.ctxCopy, paste: s.ctxPaste, selectAll: s.ctxSelectAll, copyLink: s.ctxCopyLink }
}

/**
 * @param {string} locale  zh-CN | en | ja | ko
 * @param {{ openSettings: () => void }} actions
 */
export function buildMenu(locale, actions) {
  const s = STRINGS[locale] ?? STRINGS.en
  const mac = process.platform === 'darwin'
  const settings = { label: s.settings, accelerator: 'CmdOrCtrl+,', click: actions.openSettings }

  /** @type {Electron.MenuItemConstructorOptions[]} */
  const template = []
  if (mac) {
    template.push({
      label: NAME,
      submenu: [
        { role: 'about', label: s.about },
        { type: 'separator' },
        settings,
        { type: 'separator' },
        { role: 'services', label: s.services },
        { type: 'separator' },
        { role: 'hide', label: s.hide },
        { role: 'hideOthers', label: s.hideOthers },
        { role: 'unhide', label: s.unhide },
        { type: 'separator' },
        { role: 'quit', label: s.quit },
      ],
    })
  } else {
    template.push({
      label: s.file,
      submenu: [settings, { type: 'separator' }, { role: 'quit', label: s.quit }],
    })
  }
  template.push(
    {
      label: s.edit,
      submenu: [
        { role: 'undo', label: s.undo },
        { role: 'redo', label: s.redo },
        { type: 'separator' },
        { role: 'cut', label: s.cut },
        { role: 'copy', label: s.copy },
        { role: 'paste', label: s.paste },
        { role: 'selectAll', label: s.selectAll },
      ],
    },
    {
      label: s.view,
      submenu: [
        { role: 'reload', label: s.reload },
        ...(app.isPackaged ? [] : [{ role: 'toggleDevTools', label: s.devtools }]),
        { type: 'separator' },
        { role: 'resetZoom', label: s.resetZoom },
        { role: 'zoomIn', label: s.zoomIn },
        { role: 'zoomOut', label: s.zoomOut },
        { type: 'separator' },
        { role: 'togglefullscreen', label: s.fullscreen },
      ],
    },
    {
      label: s.window,
      role: 'window',
      submenu: mac
        ? [
            { role: 'minimize', label: s.minimize },
            { role: 'zoom', label: s.zoom },
            { type: 'separator' },
            { role: 'front', label: s.front },
          ]
        : [{ role: 'minimize', label: s.minimize }, { role: 'close', label: s.close }],
    },
    {
      label: s.help,
      role: 'help',
      submenu: [
        { label: s.docs, click: () => shell.openExternal(`${REPO}#readme`) },
        { label: s.issue, click: () => shell.openExternal(`${REPO}/issues`) },
      ],
    },
  )
  return Menu.buildFromTemplate(template)
}
