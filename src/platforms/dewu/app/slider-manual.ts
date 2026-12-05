import { execFile } from 'node:child_process'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { CatbusError } from '../../../core/errors.js'
import { interactive, showLink } from '../../../core/login.js'
import type { HandlerContext } from '../../../core/registry.js'

/**
 * 得物滑块人工兜底(485 风控)——纯浏览器闭环(2026-12-03 端点闭合后重写)。
 *
 * 协议(拆解见 ../dewu-slider-protocol.md §6,均已动态实锤):
 * - 485 响应带一次性 sessionId;网页端风控 SDK pceptor.js 对任意被劫持请求见 HTTP 485 时,
 *   加载 H5 控件 https://davstatic.dewu.com/pyuntu.js 并调 window.dewuCap(config),
 *   config = {sessionId, sumei(数美指纹,可空), userId:'', info:{duToken,X-Auth-Token}, success}。
 * - 控件自己完成全流程(不经 native 桥,页面任意 origin 均可,服务端 CORS 回显放行):
 *     1) POST https://dav.dewu.com/interceptor {url:<页面>}  → 灰度/放行开关
 *     2) POST https://app.dewu.com/api/v1/h5/risk-stone-captcha/captcha/call
 *        体 {d:<加密信封>, sign:<32hex>} → data 内含挑战(type/bgList/cect),控件自行渲染;
 *     3) 用户拖滑块 → 轨迹+截图打包成信封 → POST .../captcha/verify 体 {d,sign};
 *     4) verify 成功 → options.success() → 原始请求可重放(服务端把可信状态绑到上下文)。
 * - 信封/轨迹/签名全部在控件内部完成,兜底页不需要复刻任何密码学;CLI 只负责:
 *   485 → 起本页弹浏览器 → dewuCap success 自动 POST /done → CLI 原样重发被 485 的请求。
 *
 * 兜底形态:127.0.0.1 起服务,**自动弹浏览器**,加载 pyuntu.js 原版控件;success 即自动确认,
 * 另保留手动「继续」按钮与 App 指引作兜底。重试仍 485 则提示设备/上下文不匹配或未生效。
 */

export interface SliderRetryOptions {
  /** 秒,默认 300。 */
  timeout?: number
  /** 指引页端口,默认 8778,被占用换空闲端口。 */
  port?: number
  /** 最多重试次数,默认 3。 */
  maxRetries?: number
  /** 485 起页后自动弹系统浏览器(默认关;client.send 传 true)。 */
  open?: boolean
  /** 传入控件的登录态(对齐 pceptor 的 info 字段;缺省空对象)。sumei/userId 是服务端把
   *  「滑块通过」绑定到上下文的键,必须与 CLI 重发请求所带的头同源 —— 2026-12-03 活体实测:
   *  传空值时控件 verify 成功但 CLI 重发仍 485(通过状态绑到了空指纹上,与重发上下文不匹配)。 */
  tokens?: { duToken?: string; 'X-Auth-Token'?: string; sumei?: string; userId?: string }
}

export interface SliderManualServer {
  url: string
  close(): Promise<void>
}

/** 兜底指引页等待秒数与最多重试次数（client.send 的 485 自动兜底同用）。 */
export const SLIDER_TIMEOUT = 300
export const SLIDER_RETRIES = 3

/**
 * H5 控件(CDN pyuntu.js)与 pceptor 调用形态;挑战由控件经 /captcha/call 自取,
 * 485 响应体即使不带 bgList 也能渲染 —— isRenderableChallenge 不再是渲染前提。
 * 保留导出兼容旧调用方,但现在恒返回 true(sessionId 兜底页总能尝试自取挑战)。
 */
export function isRenderableChallenge(challenge: Record<string, unknown> | undefined): boolean {
  return true
}

function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;')
}

function page(sessionId: string, tail: string, challenge: Record<string, unknown> | undefined, tokens: { duToken?: string; 'X-Auth-Token'?: string; sumei?: string; userId?: string } | undefined): string {
  // 控件 config(pceptor 同形态):顶层 sessionId + info 登录态;485 若带挑战字段则一并塞进 data。
  // sumei = 数美指纹(shumeiid)、userId = 账号 id —— 与 CLI 重发请求的头同源,服务端据此绑定通过状态
  const data = { sessionId, ...(challenge && typeof challenge === 'object' ? challenge : {}) }
  const config = JSON.stringify({
    sessionId,
    sumei: tokens?.sumei ?? '',
    userId: tokens?.userId ?? '',
    info: {
      duToken: tokens?.duToken ?? '',
      'X-Auth-Token': tokens?.['X-Auth-Token'] ?? '',
    },
    lang: 'zh',
    data,
  }).replace(/<\//g, '<\\/')
  const sid = esc(sessionId)
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>得物滑块验证 - 人工兜底</title>
<style>
  body { font-family: -apple-system, "Microsoft YaHei", sans-serif; background:#f6f7f9;
         display:flex; align-items:center; justify-content:center; min-height:100vh; margin:0; }
  .card { background:#fff; padding:32px 40px; border-radius:12px; text-align:left;
          box-shadow:0 8px 30px rgba(0,0,0,.08); max-width:560px; }
  h1 { font-size:18px; margin:0 0 10px; color:#18191c; text-align:center; }
  p, li { font-size:13px; color:#4b4b55; line-height:1.7; }
  code { background:#f0f1f5; padding:1px 6px; border-radius:4px; font-size:12px; word-break:break-all; }
  #dw-host { min-height:60px; margin:8px 0; }
  #cap-note { color:#b45309; font-size:12px; word-break:break-all; }
  #done { display:none; color:#01C2C3; font-size:15px; font-weight:600; margin-top:16px; text-align:center; }
  button { display:block; margin:20px auto 0; background:#01C2C3; color:#fff; border:0;
           padding:10px 28px; border-radius:6px; font-size:14px; cursor:pointer; }
</style>
</head>
<body>
<div class="card">
  <h1>在下方拖动滑块完成验证</h1>
  <div id="dw-host"><p style="color:#9a9aa2">验证控件加载中…</p></div>
  <p id="cap-note"></p>
  <ol>
    <li>上方是得物网页版原版滑块控件(pyuntu.js):它会自动取挑战图并提交,成功后<b>本页自动确认</b>;</li>
    <li>若控件长时间不出图:刷新本页重试一次;仍不行则去<b>得物 App</b>(与导入会话材料同一设备)完成一次滑块 —— 登录页 → 获取验证码 —— 再点下方按钮;</li>
    <li>确认后 CLI 会自动重发刚才被拦截的请求(滑块通过后可信状态绑在上下文,原样重发即可放行)。</li>
  </ol>
  <p>本次风控 sessionId(仅诊断用):<code>${sid}</code></p>
  <p id="tail">${tail}</p>
  <button onclick="fetch('/done',{method:'POST'}).then(()=>{document.getElementById('done').style.display='block'})">我已完成滑块,继续</button>
  <div id="done">已确认,正在重试…</div>
</div>
<script>
function note(m){ var d=document.getElementById('cap-note'); if(d) d.textContent = m; }
function autoDone(){ try { fetch('/done',{method:'POST'}); } catch(e){} document.getElementById('done').style.display='block'; }
window.__dewuSliderBridge = function(json){ try { fetch('/bridge',{method:'POST',body:String(json)}); } catch(e){} };
// 观测:控件对 /captcha/call 与 /captcha/verify 的完整往返(诊断用,不影响控件行为)
(function(){
  var WANTED = /risk-stone-captcha\\/(call|verify)/;
  function report(kind, url, status, body){
    try {
      var line = kind + ' ' + url.slice(-40) + ' HTTP' + status + ' ' + String(body).slice(0, 400);
      window.__dewuSliderBridge(JSON.stringify({ obs: line }));
      if (WANTED.test(url) && kind === 'resp') note('验证接口(' + (url.includes('verify') ? 'verify' : 'call') + ') HTTP' + status + ': ' + String(body).slice(0, 200));
    } catch(e){}
  }
  var XO = XMLHttpRequest.prototype.open, XS = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function(m, u){ this.__obsU = String(u); return XO.apply(this, arguments); };
  XMLHttpRequest.prototype.send = function(){
    var self = this, u = this.__obsU || '';
    if (WANTED.test(u)) {
      this.addEventListener('load', function(){ report('resp', u, self.status, self.responseText); });
      this.addEventListener('error', function(){ report('err', u, 0, 'network'); });
      try { var body = arguments[0]; if (body) report('req', u, 0, String(body).slice(0, 200)); } catch(e){}
    }
    return XS.apply(this, arguments);
  };
  var OF = window.fetch;
  window.fetch = function(input, init){
    var u = typeof input === 'string' ? input : (input && input.url) || '';
    if (!WANTED.test(u)) return OF.apply(this, arguments);
    if (init && init.body) report('req', u, 0, String(init.body).slice(0, 200));
    return OF.apply(this, arguments).then(function(r){
      var cl = r.clone();
      cl.text().then(function(t){ report('resp', u, r.status, t); }).catch(function(){});
      return r;
    }, function(e){ report('err', u, 0, String(e)); throw e; });
  };
})();
</script>
<script src="https://davstatic.dewu.com/pyuntu.js"></script>
<script>
(function(){
  var cfg = ${config};
  cfg.success = function(){ note('滑块验证通过,正在通知 CLI 重试…'); autoDone(); };
  cfg.error = function(){ note('控件上报失败(可能 sessionId 过期或网络问题):刷新本页重试,或按指引去 App 完成。'); };
  function go(){
    try {
      if (!window.dewuCap) { note('控件未加载(pyuntu.js 拉取失败),按下方指引去 App 完成。'); return; }
      window.dewuCap(cfg);
    } catch (e) { note('控件启动失败(' + e + '),按下方指引去 App 完成。'); }
  }
  if (document.readyState === 'complete') setTimeout(go, 300);
  else window.addEventListener('load', function(){ setTimeout(go, 300); });
})();
</script>
</body>
</html>
`
}

function listen(server: Server, port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const onError = (err: NodeJS.ErrnoException) => {
      server.off('listening', onListening)
      reject(err)
    }
    const onListening = () => {
      server.off('error', onError)
      resolve((server.address() as AddressInfo).port)
    }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen(port, '127.0.0.1')
  })
}

/** 尽力而为弹系统浏览器(macOS open / Windows start / Linux xdg-open),失败静默;测试环境不弹。 */
function openBrowser(url: string): void {
  if (process.env.VITEST) return
  try {
    if (process.platform === 'darwin') execFile('open', [url], () => {})
    else if (process.platform === 'win32') execFile('cmd', ['/c', 'start', '', url], () => {})
    else execFile('xdg-open', [url], () => {})
  } catch {
    // 弹不开就让用户走打印出来的链接
  }
}

/** 起人工兜底页(不打印、不检查 TTY),返回地址;控件 success 或用户点「继续」后 resolve。 */
export async function serveSliderManual(sessionId: string, options: { port?: number; timeout?: number; signal?: AbortSignal; tail?: string; challenge?: Record<string, unknown>; open?: boolean; tokens?: { duToken?: string; 'X-Auth-Token'?: string; sumei?: string; userId?: string } } = {}): Promise<SliderManualServer & { done: Promise<void> }> {
  const timeout = options.timeout ?? SLIDER_TIMEOUT
  let settle!: { resolve: () => void; reject: (e: unknown) => void }
  const done = new Promise<void>((resolve, reject) => (settle = { resolve, reject }))
  done.catch(() => {})

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
    if (req.method === 'POST' && path === '/done') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' })
      res.end('{"ok":true}')
      settle.resolve()
      return
    }
    if (req.method === 'POST' && path === '/bridge') {
      // 控件往返观测 / 信封(诊断:打到 CLI 终端,便于核对服务端对 verify 的答复)
      const chunks: Buffer[] = []
      req.on('data', (c: Buffer) => chunks.push(c))
      req.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        if (text) console.log(`[catbus] 滑块页观测: ${text.slice(0, 600)}`)
        res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' })
        res.end('{"ok":true}')
      })
      return
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
    res.end(page(sessionId, options.tail ?? '', options.challenge, options.tokens))
  })

  let port: number
  try {
    port = await listen(server, options.port ?? 8778)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EADDRINUSE' || options.port === 0) throw err
    port = await listen(server, 0)
  }

  if (options.open) openBrowser(`http://127.0.0.1:${port}`)
  const timer = setTimeout(
    () => settle.reject(new CatbusError('RISK_CONTROL', `滑块人工兜底超时:${timeout} 秒内没有确认完成`, { hint: '重新执行命令', detail: { kind: 'captcha' } })),
    timeout * 1000,
  )
  const onAbort = () => settle.reject(new CatbusError('RISK_CONTROL', '滑块人工兜底已取消', { detail: { kind: 'captcha' } }))
  options.signal?.addEventListener('abort', onAbort, { once: true })
  const close = async () => {
    clearTimeout(timer)
    options.signal?.removeEventListener('abort', onAbort)
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
  return { url: `http://127.0.0.1:${port}`, done, close }
}

/** 是否为滑块 485(dewu client.send 抛出的 RISK_CONTROL,detail.kind=captcha 且带 sessionId)。 */
export function isSliderChallenge(err: unknown): err is CatbusError {
  if (!(err instanceof CatbusError)) return false
  const d = (err as { detail?: { kind?: string; code?: number; sessionId?: unknown } }).detail
  return err.code === 'RISK_CONTROL' && d?.kind === 'captcha' && d?.code === 485 && typeof d?.sessionId === 'string' && !!d.sessionId
}

/** 485 错误 detail 里的挑战数据(485 响应的 data 对象,client.send 放进 detail)。 */
function challengeOf(err: CatbusError): Record<string, unknown> | undefined {
  const d = (err as CatbusError & { detail?: { challenge?: unknown } }).detail
  return d?.challenge && typeof d.challenge === 'object' ? (d.challenge as Record<string, unknown>) : undefined
}

/**
 * 人工兜底 + 自动重试:跑 attempt,命中 485 滑块时起兜底页(自动弹浏览器)等用户完成滑块,
 * 控件 success 自动确认后原样重发(最多 maxRetries 次,间隔 ≥1.6 秒尊重风控节流)。
 * 非交互终端(或重试仍 485)时抛 RISK_CONTROL。
 *
 * DewuClient.send 已内置同一套兜底(485 自动起页并弹浏览器);本包装器供自建请求流程
 * (不经 DewuClient 的调用方)复用,二选一使用,不要嵌套。
 */
export async function withSliderRetry<T>(ctx: HandlerContext, attempt: () => Promise<T>, options: SliderRetryOptions = {}): Promise<T> {
  const maxRetries = options.maxRetries ?? SLIDER_RETRIES
  let sessionId = ''
  for (let i = 0; ; i++) {
    try {
      return await attempt()
    } catch (err) {
      if (!isSliderChallenge(err) || i >= maxRetries) {
        if (isSliderChallenge(err)) {
          throw new CatbusError('RISK_CONTROL', `滑块验证未通过(${maxRetries} 次重试后仍要求校验)`, {
            hint: '确认在浏览器里完成了滑块(或与导入会话材料同一设备的 App 上完成);风控有不确定性,稍后重试',
            detail: (err as CatbusError & { detail?: unknown }).detail,
          })
        }
        throw err
      }
      const detail = (err as CatbusError & { detail?: { sessionId?: string } }).detail
      sessionId = (detail?.sessionId ?? '') as string
      if (!interactive()) {
        throw new CatbusError('RISK_CONTROL', '需要人工完成滑块验证,但当前不是交互式终端', {
          hint: '在终端里重新执行这条命令,按提示完成滑块',
          detail: { kind: 'captcha', sessionId },
        })
      }
      const s = await serveSliderManual(sessionId, { ...options, signal: ctx.signal, challenge: challengeOf(err) })
      const seconds = options.timeout ?? SLIDER_TIMEOUT
      showLink(s.url, `得物要求滑块验证:请在弹出的页面里完成滑块(${seconds} 秒内)`, `${s.url}(得物滑块验证,完成滑块后自动重试,${seconds} 秒内)`)
      try {
        await s.done
      } finally {
        await s.close()
      }
      // 重发节流:连发间隔 ≥1.2 秒(风控红线),再放宽些
      await new Promise((r) => setTimeout(r, 1600))
    }
  }
}
