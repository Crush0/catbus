import { getConfig, checkBridgeUrl } from '../../../core/config.js'
import { CatbusError } from '../../../core/errors.js'
import { jsonLoads } from '../../../core/py.js'
import { isGuest } from '../../../core/toolkit.js'
import type { HandlerContext } from '../../../core/registry.js'
import { APP_HOST } from './client.js'

/**
 * 本机得物签名桥（AGENTS 5.12）。身份类接口（biz-aggregate/me/user-index 等）要求活会话
 * 风控头族 sks/skc/skt/adi/stoken——这些由得物 SZStone native 现算、每请求变、绑活会话，
 * 纯 Node 复刻不了、抓回来重放也 460（2026-12-04 定案）。所以身份请求不在 catbus 侧发，
 * 而是交给常驻本机的签名桥（模拟器 + frida，RE 工作区 sign-bridge/bridge.py）：
 * 桥在 App 内部真实发出请求、带全套 native 头，把响应交回 catbus 归一化。
 * 风控头全程只存在于模拟器 App 内，不落 catbus、不替换、不存储。
 *
 * 这是第 1、2 节「只需要 Node」的例外，和 auth mint 同类：依赖本机逆向环境（python3 + frida +
 * 运行中的模拟器 + 桥脚本），CI 不可用。桥地址只允许回环（见 checkBridgeUrl）。
 */

const DEFAULT_BRIDGE = 'http://127.0.0.1:8765'

/** 桥对 `POST /request` 的应答。 */
interface BridgeResponse {
  status: number
  headers?: Record<string, string>
  body?: string
  requestHeaders?: Record<string, string>
  error?: string
}

/**
 * 解析桥地址：`--bridge`（暂不开放）> 环境变量 CATBUS_DEWU_BRIDGE > 配置 dewu.bridge_url >
 * 默认 http://127.0.0.1:8765。全部走 checkBridgeUrl（只允许回环 http）。
 */
export async function resolveBridgeUrl(opts: { env?: NodeJS.ProcessEnv; configured?: string | null } = {}): Promise<string> {
  const env = opts.env ?? process.env
  const configured = opts.configured ?? ((await getConfig(['dewu', 'bridge_url'])) as string | null)
  const raw = env.CATBUS_DEWU_BRIDGE || configured || DEFAULT_BRIDGE
  return checkBridgeUrl(raw).replace(/\/+$/, '')
}

/**
 * 经本机桥代发一条身份请求，返回得物响应体（已 JSON 解析的信封 `{code,data,...}`）。
 * 桥连不上（没起/没配）→ USAGE（本机逆向依赖缺失，和 auth mint 缺脚本同类）。
 * 桥代发后按业务码判定：200 成功；460 身份被打热 → RISK_CONTROL；401 登录态 → AUTH_*；
 * 485 滑块（在模拟器 App 里完成）→ RISK_CONTROL；其余 UPSTREAM。风控头由桥在 App 内处理，
 * catbus 不发送、不接收明文。
 */
export async function bridgeIdentityRequest(
  ctx: HandlerContext,
  req: { path: string; method?: 'GET' | 'POST'; body?: Record<string, unknown>; query?: [string, unknown][]; host?: string },
  opts: { bridgeUrl?: string; fetchImpl?: typeof fetch } = {},
): Promise<any> {
  const bridgeUrl = opts.bridgeUrl ?? (await resolveBridgeUrl())
  const doFetch = opts.fetchImpl ?? fetch
  const host = req.host ?? APP_HOST
  const url = req.query?.length
    ? host + req.path + '?' + new URLSearchParams(req.query.map(([k, v]) => [k, String(v)])).toString()
    : host + req.path
  const payload = {
    method: req.method ?? 'POST',
    url,
    headers: { 'Content-Type': 'application/json' },
    body: req.body ? JSON.stringify(req.body) : '',
    contentType: 'application/json',
  }
  let res: Response
  try {
    res = await doFetch(`${bridgeUrl}/request`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: ctx.signal,
    })
  } catch (e) {
    if (ctx.signal?.aborted) throw e
    // 连不上：桥没起或地址不对。身份接口的本机逆向依赖缺失，按 USAGE 报（同 auth mint 缺脚本）。
    throw new CatbusError('USAGE', `连不上得物签名桥（${bridgeUrl}）：${(e as Error).message}`, {
      hint: '身份接口要本机签名桥代发（模拟器 + frida）。先起桥：python3 <RE 工作区>/sign-bridge/bridge.py；或用 CATBUS_DEWU_BRIDGE / catbus config set dewu.bridge_url 指定回环地址',
    })
  }
  let out: BridgeResponse
  try {
    out = (await res.json()) as BridgeResponse
  } catch {
    throw new CatbusError('UPSTREAM', `签名桥返回的不是 JSON（HTTP ${res.status}）`, { detail: { status: res.status } })
  }
  if (!res.ok || out.error) {
    throw new CatbusError('UPSTREAM', `签名桥内部错误：${out.error ?? `HTTP ${res.status}`}`, {
      hint: '检查桥是否连着模拟器（frida RPC），看桥的 stderr',
      detail: { bridge_status: res.status },
    })
  }
  let envelope: any
  try {
    envelope = jsonLoads(out.body ?? '')
  } catch {
    throw new CatbusError('UPSTREAM', `得物经桥返回的不是 JSON（App HTTP ${out.status}）`, { detail: { status: out.status ?? null } })
  }
  return checkBridgeEnvelope(envelope, ctx)
}

/** 桥代发响应的业务码判定（桥内已处理 485 滑块与签名，所以这里不重试、不兜底）。 */
function checkBridgeEnvelope(body: any, ctx: HandlerContext): any {
  const code = body?.code
  if (code === 200 || code === '200') return body
  const msg = String(body?.msg ?? body?.message ?? '')
  if (code === 401 || code === '401') {
    if (isGuest(ctx)) {
      throw new CatbusError('AUTH_REQUIRED', msg || '桥内 App 未登录', {
        hint: '在模拟器的得物 App 里登录目标账号后重试（桥代发用 App 自身的登录态）',
        detail: { code },
      })
    }
    throw new CatbusError('AUTH_EXPIRED', msg || '桥内 App 的登录态已失效', {
      hint: '在模拟器的得物 App 里重新登录后重试',
      detail: { code, msg: msg || null },
    })
  }
  if (code === 460 || code === '460') {
    throw new CatbusError('RISK_CONTROL', msg || '请稍后重试', {
      hint: '得物风控：该设备 / 身份被端点打热，静置数分钟到数小时自愈；稍后重试（身份请求已走本机桥，风控头由 App 现算，这里的 460 是服务端对该身份的限频）',
      detail: { kind: 'rate_limit', code: 460 },
    })
  }
  if (code === 485 || code === '485') {
    throw new CatbusError('RISK_CONTROL', msg || '需要滑块验证', {
      hint: '得物要求滑块：在模拟器的得物 App 里完成一次滑块后重试（桥代发在 App 内，滑块也在 App 内完成）',
      detail: { kind: 'captcha', code: 485 },
    })
  }
  throw new CatbusError('UPSTREAM', msg || `得物返回业务码 ${code}`, { detail: { code: code ?? null, response: body } })
}
