// catbus 桌面版（原型）：Electron 只负责窗口；catbus 的服务和命令都跑在应用附带的官方 Node 上。
//
//   Electron 主进程 ──spawn──> 附带的 node server.mjs（WebUI 服务 + bridge）
//                                  └──spawn──> 同一个 node dist/cli/main.js（每条命令）
//   BrowserWindow ──http──> 127.0.0.1:<随机端口>
//
// 开发时（未打包）：catbus 取仓库根目录，Node 取 CATBUS_DESKTOP_NODE 或 PATH 里的 node。
// CATBUS_DESKTOP_DEMO=1 或 --demo 时以演示模式启动。

import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, nativeTheme, Notification, screen, session, shell } from 'electron'
import { spawn } from 'node:child_process'
import { createWriteStream, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, extname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { buildMenu, contextMenuLabels, pickLocale } from './menu.mjs'

const here = dirname(fileURLToPath(import.meta.url))

// 应用名：菜单栏、关于面板、日志目录（~/Library/Logs/Catbus）都用它；开发时不改的话会显示 Electron
app.setName('Catbus')
app.setAppUserModelId?.('io.github.cv-cat.catbus')
const demo = process.env.CATBUS_DESKTOP_DEMO === '1' || process.argv.includes('--demo')

function runtime() {
  if (app.isPackaged) {
    const res = process.resourcesPath
    return {
      node: join(res, 'node', process.platform === 'win32' ? 'node.exe' : join('bin', 'node')),
      server: join(res, 'server.mjs'),
      catbus: join(res, 'catbus', 'node_modules', 'catbus-cli'),
    }
  }
  return {
    node: process.env.CATBUS_DESKTOP_NODE || 'node',
    server: join(here, 'server.mjs'),
    catbus: join(here, '..'),
  }
}

/** @type {import('node:child_process').ChildProcess | null} */
let server = null
let origin = null

/** Restart attempts counter for unexpected server exits */
let restartCount = 0
const MAX_RESTARTS = 2

function startServer() {
  const rt = runtime()
  const logDir = app.getPath('logs')
  mkdirSync(logDir, { recursive: true })
  const logPath = join(logDir, 'server.log')

  // Rotate log if > 5 MB
  try {
    const st = statSync(logPath)
    if (st.size > 5 * 1024 * 1024) {
      const rotated = join(logDir, 'server.log.1')
      try { writeFileSync(rotated, readFileSync(logPath)) } catch {}
      try { writeFileSync(logPath, '') } catch {}
    }
  } catch {}

  const log = createWriteStream(logPath, { flags: 'a' })
  log.on('error', () => {})
  log.write(`\n--- ${new Date().toISOString()} node=${rt.node} catbus=${rt.catbus}\n`)

  const args = [rt.server, rt.catbus, '--port', String(savedPort())]
  if (demo) args.push('--demo')
  // 不把 Electron 的环境变量传下去：子进程是普通 Node
  const env = { ...process.env }
  for (const k of Object.keys(env)) if (k.startsWith('ELECTRON_')) delete env[k]
  delete env.CATBUS_BIN

  const child = spawn(rt.node, args, {
    stdio: ['pipe', 'pipe', 'pipe'],
    env,
    windowsHide: true,
    detached: process.platform !== 'win32',
  })
  server = child
  child.stderr.pipe(log)

  return new Promise((resolve, reject) => {
    let settled = false
    const cleanup = (err) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      rl.close()
      if (err) {
        log.end()
        try { child.stdin?.end() } catch {}
        try { child.kill() } catch {}
        if (process.platform !== 'win32' && child.pid) {
          try { process.kill(-child.pid, 'SIGTERM') } catch {}
        }
        server = null
        reject(err)
      }
    }
    const timer = setTimeout(() => cleanup(new Error(`本地服务 20 秒内没有就绪，日志：${logPath}`)), 20_000)
    const rl = createInterface({ input: child.stdout })
    rl.on('line', (line) => {
      let msg
      try { msg = JSON.parse(line) } catch { return log.write(`${line}\n`) }
      if (msg?.type === 'ready') {
        if (settled) return
        settled = true
        clearTimeout(timer)
        log.write(`ready port=${msg.port} node=${msg.node} fallback=${!!msg.fallback}\n`)
        if (!msg.fallback) savePort(msg.port)
        resolve(msg.port)
      }
    })
    child.once('error', (e) => cleanup(new Error(`无法启动 Node（${rt.node}）：${e.message}`)))
    child.once('exit', (code, signal) => {
      cleanup(new Error(`本地服务退出（${code ?? signal}），日志：${logPath}`))
      log.write(`exit code=${code} signal=${signal}\n`)
      log.end()
      server = null
      if (origin && !quitting) {
        restartCount++
        if (restartCount <= MAX_RESTARTS) {
          log.write?.(`[auto-restart] attempt ${restartCount}/${MAX_RESTARTS}\n`)
          startServer().then((port) => {
            origin = `http://127.0.0.1:${port}`
            const [win] = BrowserWindow.getAllWindows()
            if (win) win.loadURL(`${origin}/${demo ? '?demo' : ''}`)
          }).catch((e2) => {
            dialog.showErrorBox('catbus', `本地服务意外退出，自动重启失败。\n${e2?.message ?? e2}\n日志：${logPath}`)
            app.quit()
          })
        } else {
          dialog.showErrorBox('catbus', `本地服务意外退出（${code ?? signal}）。\n日志：${logPath}`)
          app.quit()
        }
      }
    })
  })
}

/**
 * 页面的 localStorage（设置、本地收藏、搜索历史……）按 origin 存，端口变了就全丢了：
 * 所以端口要固定。默认 47815，记在 userData/port；被占用时服务退回随机端口，并记下新的。
 */
const DEFAULT_PORT = 47815
function portFile() { return join(app.getPath('userData'), 'port') }
function savedPort() {
  try {
    const n = Number(readFileSync(portFile(), 'utf8').trim())
    if (Number.isInteger(n) && n > 1024 && n < 65536) return n
  } catch {}
  return DEFAULT_PORT
}
function savePort(port) {
  try { if (port !== savedPort()) writeFileSync(portFile(), String(port)) } catch {}
}

function stopServer() {
  if (!server) return
  try { server.stdin?.end() } catch {}
  if (process.platform !== 'win32' && server.pid) {
    try { process.kill(-server.pid, 'SIGTERM') } catch {}
  }
  try { server.kill() } catch {}
  server = null
}

function isLocal(url) {
  try { return new URL(url).origin === origin } catch { return false }
}

function openExternal(url) {
  try {
    const u = new URL(url)
    if (u.protocol === 'https:' || u.protocol === 'http:') shell.openExternal(u.href)
  } catch {}
}

const mac = process.platform === 'darwin'

/**
 * macOS 去掉标题栏后，红绿灯放进侧栏卡片的左上角（原来设置按钮的位置）。
 * 侧栏卡片在 (16, 16)，设置按钮在卡片内 (14, 14)、高 36，中心在窗口的 y = 48；
 * 红绿灯约 12px 高，所以顶边放在 y = 42。
 */
const TRAFFIC_LIGHTS = { x: 32, y: 42 }

/**
 * 只在桌面版注入的样式，不改 web/ 的源码：
 * - 有红绿灯时（html.catbus-mac），设置、本地收藏两个按钮从侧栏顶角挪到标语那一行的左右两端，
 *   给红绿灯和吉祥物头像让出位置（按钮高 36，中心对齐标语，卡片内 top 172）；
 * - 顶部一条透明的拖动区（拖动窗口、双击缩放），按钮、输入框、链接照常可点。
 */
const DESKTOP_CSS = `
  * { scrollbar-width: thin; scrollbar-color: var(--hair) transparent; }
  body, button, label, select, nav, .sidebar { -webkit-user-select: none; user-select: none; }
  input, textarea, [contenteditable="true"], pre, code { -webkit-user-select: text; user-select: text; }
`

const MAC_CSS = `
  html.catbus-mac .sidebar.desktop .settings-btn,
  html.catbus-mac .sidebar.desktop .local-btn:not(.shifted) { top: 172px; }
  html.catbus-mac .sidebar .rail-toggle { margin-top: 36px; }
  .catbus-drag {
    position: fixed; top: 0; left: 0; right: 0; height: 40px;
    z-index: 2147483647; pointer-events: none;
    -webkit-app-region: drag; app-region: drag;
  }
  button, a, input, textarea, select, label, [role="button"], [role="switch"], [role="combobox"],
  [role="tab"], [role="option"], [role="dialog"],
  .avatar.interactive, [role="listbox"], [role="menu"], [role="menuitem"], [role="menuitemcheckbox"],
  [role="radiogroup"], [role="radio"], [role="slider"], [tabindex]:not([tabindex="-1"]),
  video, iframe, .no-drag { -webkit-app-region: no-drag; app-region: no-drag; }
`

function decorateMac(win) {
  win.webContents.insertCSS(MAC_CSS)
  win.webContents.executeJavaScript(`(() => {
    if (!document.querySelector('.catbus-drag')) {
      const d = document.createElement('div'); d.className = 'catbus-drag'; document.body.appendChild(d)
    }
    document.documentElement.classList.toggle('catbus-mac', ${!win.isFullScreen()})
  })()`).catch(() => {})
}

function setTrafficLights(win, on) {
  win.webContents.executeJavaScript(`document.documentElement.classList.toggle('catbus-mac', ${on})`).catch(() => {})
}

// ── Window state persistence ──
const WINDOW_STATE_FILE = () => join(app.getPath('userData'), 'window.json')
function loadWindowState() {
  try {
    const data = JSON.parse(readFileSync(WINDOW_STATE_FILE(), 'utf8'))
    return { width: data.width, height: data.height, x: data.x, y: data.y, maximized: !!data.maximized }
  } catch { return null }
}
function saveWindowState(win) {
  try {
    const maximized = win.isMaximized()
    const bounds = maximized ? (win._normalBounds ?? win.getBounds()) : win.getBounds()
    writeFileSync(WINDOW_STATE_FILE(), JSON.stringify({
      width: bounds.width, height: bounds.height, x: bounds.x, y: bounds.y, maximized,
    }))
  } catch {}
}

// ── Downloads directory (Downloads/catbus) & saved path mapping ──
function catbusDownloadDir() {
  const dir = join(app.getPath('downloads'), 'catbus')
  mkdirSync(dir, { recursive: true })
  return dir
}
const DOWNLOAD_MAP_FILE = () => join(app.getPath('userData'), 'downloads-map.json')
/** @type {Map<string, string> | null} */
let downloadMap = null
function getDownloadMap() {
  if (!downloadMap) {
    let entries = []
    try {
      const data = JSON.parse(readFileSync(DOWNLOAD_MAP_FILE(), 'utf8'))
      if (data && typeof data === 'object' && !Array.isArray(data)) entries = Object.entries(data)
    } catch {}
    downloadMap = new Map(entries)
  }
  return downloadMap
}
function saveDownloadMap(map) {
  try {
    const entries = [...map.entries()]
    const trimmed = entries.length > 500 ? entries.slice(-500) : entries
    writeFileSync(DOWNLOAD_MAP_FILE(), JSON.stringify(Object.fromEntries(trimmed)))
  } catch {}
}
function recordDownloadPath(url, savePath) {
  try {
    const u = new URL(url)
    const map = getDownloadMap()
    const mItem = u.pathname.match(/^\/api\/download\/([^/]+)\/([^/]+)\/file$/)
    const mBatch = u.pathname.match(/^\/api\/download\/([^/]+)\/file$/)
    if (mItem) {
      const batchId = decodeURIComponent(mItem[1])
      const itemId = decodeURIComponent(mItem[2])
      map.set(`${batchId}:${itemId}`, savePath)
      if (!map.has(batchId)) map.set(batchId, savePath)
    } else if (mBatch) {
      const batchId = decodeURIComponent(mBatch[1])
      const only = u.searchParams.getAll('item')
      if (only.length === 1) {
        map.set(`${batchId}:${only[0]}`, savePath)
        if (!map.has(batchId)) map.set(batchId, savePath)
      } else {
        map.set(batchId, savePath)
      }
    } else {
      return
    }
    saveDownloadMap(map)
  } catch {}
}

// ── Non-colliding download filename ──
function uniquePath(dir, name) {
  const ext = extname(name)
  const base = basename(name, ext)
  let p = join(dir, name)
  let i = 1
  while (existsSync(p)) {
    p = join(dir, `${base} (${i})${ext}`)
    i++
  }
  return p
}

/** @type {BrowserWindow | null} */
let win = null

function createWindow() {
  const saved = loadWindowState()
  const { workAreaSize } = screen.getPrimaryDisplay()
  const defaults = {
    width: Math.min(1440, workAreaSize.width),
    height: Math.min(900, workAreaSize.height),
  }
  const opts = saved ?? defaults

  win = new BrowserWindow({
    width: opts.width,
    height: opts.height,
    ...(saved && saved.x != null ? { x: saved.x, y: saved.y } : {}),
    // 低于 1025px 时侧栏会收成窄栏，放不下红绿灯
    minWidth: 1100,
    minHeight: 640,
    title: 'catbus',
    show: false,
    // 首帧前的底色与 WebUI 的 --bg 一致，避免白闪
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#14172a' : '#f3f4f7',
    // macOS：去掉标题栏，红绿灯浮在侧栏里；Windows / Linux：保留系统边框，菜单栏自动隐藏（Alt 唤出）
    ...(mac ? { titleBarStyle: 'hidden', trafficLightPosition: TRAFFIC_LIGHTS } : { autoHideMenuBar: true }),
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, preload: join(here, 'preload.cjs') },
  })

  if (saved?.maximized) win.maximize()

  // Track normal bounds so we persist them even when maximized
  win.on('move', () => { if (!win.isMaximized()) win._normalBounds = win.getBounds() })
  win.on('resize', () => { if (!win.isMaximized()) win._normalBounds = win.getBounds() })
  win.on('close', () => saveWindowState(win))

  win.webContents.on('dom-ready', () => {
    win.webContents.insertCSS(DESKTOP_CSS).catch(() => {})
  })

  if (mac) {
    win.webContents.on('dom-ready', () => decorateMac(win))
    win.webContents.on('did-finish-load', () => decorateMac(win))
    // 全屏时没有红绿灯：设置按钮回到原位
    win.on('enter-full-screen', () => setTrafficLights(win, false))
    win.on('leave-full-screen', () => setTrafficLights(win, true))
  }

  // Security: prevent webview attachment
  win.webContents.on('will-attach-webview', (e) => e.preventDefault())

  // 平台原链接、验证链接等：交给系统浏览器
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (!isLocal(url)) openExternal(url)
    return { action: 'deny' }
  })
  win.webContents.on('will-navigate', (e, url) => {
    if (!isLocal(url)) { e.preventDefault(); openExternal(url) }
  })

  // Context menu
  win.webContents.on('context-menu', (_e, params) => {
    const labels = contextMenuLabels(menuLocale ?? 'en')
    /** @type {Electron.MenuItemConstructorOptions[]} */
    const items = []
    if (params.isEditable) {
      items.push(
        { label: labels.cut, role: 'cut', enabled: params.editFlags.canCut },
        { label: labels.copy, role: 'copy', enabled: params.editFlags.canCopy },
        { label: labels.paste, role: 'paste', enabled: params.editFlags.canPaste },
        { type: 'separator' },
        { label: labels.selectAll, role: 'selectAll', enabled: params.editFlags.canSelectAll },
      )
    } else {
      if (params.selectionText) {
        items.push({ label: labels.copy, role: 'copy', enabled: params.editFlags.canCopy })
      }
      if (params.linkURL) {
        if (items.length) items.push({ type: 'separator' })
        items.push({ label: labels.copyLink, click: () => clipboard.writeText(params.linkURL) })
      }
      if (!params.selectionText && !params.linkURL) {
        items.push(
          { label: labels.paste, role: 'paste', enabled: params.editFlags.canPaste },
          { type: 'separator' },
          { label: labels.selectAll, role: 'selectAll', enabled: params.editFlags.canSelectAll },
        )
      }
    }
    if (items.length) Menu.buildFromTemplate(items).popup({ window: win })
  })

  win.once('ready-to-show', () => win.show())
  return win
}

let quitting = false

/** 菜单「设置…」：打开 WebUI 的设置弹窗（已打开时不动；设置按钮点一下是切换） */
function openSettings() {
  let w = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0]
  let created = false
  if (!w) {
    if (!origin) return
    w = createWindow()
    w.loadURL(`${origin}/${demo ? '?demo' : ''}`)
    created = true
  } else {
    if (w.isMinimized()) w.restore()
    w.show()
    w.focus()
  }
  const dispatch = () => {
    w.webContents.executeJavaScript(`window.dispatchEvent(new CustomEvent('catbus:open-settings'))`).catch(() => {})
  }
  if (created || w.webContents.isLoadingMainFrame()) {
    w.webContents.once('did-finish-load', dispatch)
  } else {
    dispatch()
  }
}

let menuLocale = null
function setMenuLocale(locale) {
  if (locale === menuLocale) return
  menuLocale = locale
  Menu.setApplicationMenu(buildMenu(locale, { openSettings }))
}

function setupMenu() {
  // WebUI 加载前先按系统语言；之后跟随 WebUI 的 <html lang>（设置里的语言）
  setMenuLocale(pickLocale(app.getPreferredSystemLanguages()[0] ?? app.getLocale()))
  ipcMain.on('catbus:locale', (e, lang) => {
    if (e.senderFrame !== e.sender.mainFrame) return
    if (!origin || !isLocal(e.senderFrame?.url ?? '')) return
    setMenuLocale(pickLocale(lang))
  })
  ipcMain.on('catbus:theme', (e, theme) => {
    if (e.senderFrame !== e.sender.mainFrame) return
    if (!origin || !isLocal(e.senderFrame?.url ?? '')) return
    const w = BrowserWindow.getAllWindows()[0]
    if (w) w.setBackgroundColor(theme === 'dark' ? '#14172a' : '#f3f4f7')
  })
  let version = app.getVersion()
  try { version = JSON.parse(readFileSync(join(runtime().catbus, 'package.json'), 'utf8')).version } catch {}
  app.setAboutPanelOptions({ applicationName: 'Catbus', applicationVersion: version, version: '', copyright: 'MIT · cv-cat' })
}

if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on('second-instance', () => {
    const [w] = BrowserWindow.getAllWindows()
    if (w) { if (w.isMinimized()) w.restore(); w.focus() }
  })

  app.whenReady().then(async () => {
    // Security: permission handlers
    session.defaultSession.setPermissionRequestHandler((_wc, perm, cb) =>
      cb(perm === 'fullscreen' || perm === 'clipboard-sanitized-write'))
    session.defaultSession.setPermissionCheckHandler((_wc, perm) =>
      perm === 'fullscreen' || perm === 'clipboard-sanitized-write')

    // Auto-save downloads from local server to Downloads/catbus (no Save-As dialog)
    session.defaultSession.on('will-download', (_e, item) => {
      const url = item.getURL()
      if (!isLocal(url)) return
      const dir = catbusDownloadDir()
      const savePath = uniquePath(dir, item.getFilename())
      item.setSavePath(savePath)
      item.once('done', (_e2, state) => {
        if (state === 'completed') recordDownloadPath(url, savePath)
      })
    })

    ipcMain.handle('catbus:open-download-folder', async (e, batchId, itemId) => {
      if (e.senderFrame !== e.sender.mainFrame) return
      if (!origin || !isLocal(e.senderFrame?.url ?? '')) return
      const map = getDownloadMap()
      const keys = []
      if (typeof batchId === 'string' && typeof itemId === 'string') keys.push(`${batchId}:${itemId}`)
      if (typeof batchId === 'string') keys.push(batchId)
      for (const k of keys) {
        const p = map.get(k)
        if (p && existsSync(p)) {
          shell.showItemInFolder(p)
          return
        }
      }
      await shell.openPath(catbusDownloadDir())
    })

    const activeNotifications = new Set()
    ipcMain.handle('catbus:notify-sub', (e, payload) => {
      if (e.senderFrame !== e.sender.mainFrame) return false
      if (!origin || !isLocal(e.senderFrame?.url ?? '')) return false
      if (!Notification.isSupported()) return false
      if (!payload || typeof payload !== 'object') return false
      const title = typeof payload.title === 'string' ? payload.title.trim().slice(0, 200) : ''
      const body = typeof payload.body === 'string' ? payload.body.trim().slice(0, 500) : ''
      const subId = typeof payload.id === 'string' ? payload.id : null
      if (!title && !body) return false

      const n = new Notification({ title: title || 'Catbus', body })
      activeNotifications.add(n)
      const release = () => activeNotifications.delete(n)
      n.once('close', release)
      n.once('failed', release)
      n.once('click', () => {
        release()
        let w = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0]
        let created = false
        if (!w) {
          if (!origin) return
          w = createWindow()
          w.loadURL(`${origin}/${demo ? '?demo' : ''}`)
          created = true
        } else {
          if (w.isMinimized()) w.restore()
          w.show()
          w.focus()
        }
        const dispatch = () => {
          w.webContents.executeJavaScript(`window.dispatchEvent(new CustomEvent('catbus:open-sub', { detail: ${JSON.stringify(subId)} }))`).catch(() => {})
        }
        if (created || w.webContents.isLoadingMainFrame()) {
          w.webContents.once('did-finish-load', dispatch)
        } else {
          dispatch()
        }
      })
      n.show()
      return true
    })

    // Parallelize startup: menu + window creation + server start
    setupMenu()
    const w = createWindow()
    try {
      const port = await startServer()
      origin = `http://127.0.0.1:${port}`
    } catch (e) {
      dialog.showErrorBox('catbus 启动失败', String(e?.message ?? e))
      stopServer()
      app.exit(1)
      return
    }
    w.loadURL(`${origin}/${demo ? '?demo' : ''}`)
    app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow().loadURL(`${origin}/${demo ? '?demo' : ''}`) })
  })

  app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit() })
  app.on('before-quit', () => { quitting = true; stopServer() })
}
