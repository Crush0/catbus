// 桌面版的 preload（sandbox 下只能是 CommonJS）：暴露桌面能力（打开下载文件夹），
// 并把 WebUI 当前的界面语言和主题告诉主进程，让应用菜单与设置里选的语言一致，窗口底色与主题一致。
// WebUI 换语言时会改 <html lang>（web/src/i18n/index.ts），换主题时会改 <html data-theme>。
const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('catbusDesktop', {
  isDesktop: true,
  openDownloadFolder: (batchId, itemId) => ipcRenderer.invoke('catbus:open-download-folder', batchId, itemId),
  notifySub: (payload) => ipcRenderer.invoke('catbus:notify-sub', payload),
})

window.addEventListener('DOMContentLoaded', () => {
  const html = document.documentElement
  let lastLang = ''
  let lastTheme = ''
  const sendLang = () => {
    if (html.lang && html.lang !== lastLang) ipcRenderer.send('catbus:locale', (lastLang = html.lang))
  }
  const sendTheme = () => {
    const theme = html.getAttribute('data-theme') || ''
    if (theme && theme !== lastTheme) ipcRenderer.send('catbus:theme', (lastTheme = theme))
  }
  sendLang()
  sendTheme()
  new MutationObserver((mutations) => {
    for (const m of mutations) {
      if (m.attributeName === 'lang') sendLang()
      if (m.attributeName === 'data-theme') sendTheme()
    }
  }).observe(html, { attributes: true, attributeFilter: ['lang', 'data-theme'] })
})
