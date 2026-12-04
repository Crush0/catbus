// 桌面版的本地服务：由应用附带的官方 Node 运行（不是 Electron 的 Node）。
// 复用 catbus 的 WebUI 服务（dist/webui/server.js），只监听 127.0.0.1 的随机端口，
// 不写 ~/.catbus/cache/webui/server.json，所以和命令行的 `catbus web` 互不干扰。
//
// 用法：node server.mjs <catbus 包目录> [--port <端口>] [--demo]
// 端口被占用时退回随机端口（就绪消息里给出实际端口）。
// 就绪后在 stdout 写一行 JSON：{"type":"ready","port":<端口>}
// stdin 关闭（Electron 退出或崩溃）、SIGTERM、SIGINT 时退出。

import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'

// 桌面版只连 127.0.0.1，绕过所有代理
process.env.NO_PROXY = process.env.no_proxy = '*,0.0.0.0/0,::/0'

const [root, ...rest] = process.argv.slice(2)
if (!root) {
  process.stderr.write('用法：node server.mjs <catbus 包目录> [--demo]\n')
  process.exit(2)
}
const demo = rest.includes('--demo')
const i = rest.indexOf('--port')
const raw = i >= 0 ? Number(rest[i + 1]) : 0
const want = Number.isInteger(raw) && raw >= 1025 && raw <= 65535 ? raw : 0

const s = await import(pathToFileURL(join(root, 'dist', 'webui', 'server.js')).href)
if (!s.appBuilt()) {
  process.stderr.write(`找不到 WebUI 资源：${s.APP_DIR}\n`)
  process.exit(1)
}

let started
if (want > 0) {
  const MAX_RETRIES = 5
  const RETRY_DELAY = 200
  for (let attempt = 0; ; attempt++) {
    try {
      started = await s.startServer({ host: '127.0.0.1', port: want, demo })
      break
    } catch (e) {
      if (e?.code !== 'EADDRINUSE') throw e
      if (attempt < MAX_RETRIES) {
        await delay(RETRY_DELAY)
        continue
      }
      // 重试耗尽，退回随机端口
      started = await s.startServer({ host: '127.0.0.1', port: 0, demo })
      break
    }
  }
} else {
  started = await s.startServer({ host: '127.0.0.1', port: 0, demo })
}
process.stdout.write(`${JSON.stringify({ type: 'ready', port: started.port, node: process.version, fallback: want > 0 && started.port !== want })}\n`)

let closing = false
function shutdown() {
  if (closing) return
  closing = true
  started.close?.()
  started.server.closeAllConnections()
  started.server.close(() => process.exit(0))
  setTimeout(() => process.exit(0), 3000).unref()
}
process.on('SIGTERM', shutdown)
process.on('SIGINT', shutdown)
// 父进程（Electron）没了，管道就会关闭：不留孤儿服务
process.stdin.on('end', shutdown)
process.stdin.on('close', shutdown)
process.stdin.resume()
