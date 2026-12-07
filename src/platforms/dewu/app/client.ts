import { CatbusError } from '../../../core/errors.js'
import { type HttpClient, type HttpResponse } from '../../../core/http.js'
import { compactJson, jsonLoads, type Scalar } from '../../../core/py.js'
import * as rand from '../../../core/rand.js'
import { isGuest } from '../../../core/toolkit.js'
import type { HandlerContext } from '../../../core/registry.js'
import { httpClient } from '../../../core/toolkit.js'
import * as dhw from './dhw.js'
import * as ltkmod from './ltk.js'
import { buildCanonical, newSign, newSignFromCanonical, newSignQuery, PLATFORM, queryCanonical, V, type QueryInput } from './sign.js'
import { serveSliderManual, SLIDER_RETRIES, SLIDER_TIMEOUT } from './slider-manual.js'
import { showLink, interactive } from '../../../core/login.js'

export const APP_HOST = 'https://app.dewu.com'
export const M_HOST = 'https://m.dewu.com'
export const IPV4_HOST = 'https://ipv4.dewu.com'

export const UA = 'duapp/6.4.5(android;17)'

/** 460 的自动重发退避（毫秒）：跨 ~70s 四次，覆盖"瞬时 460"（多桶不一致/短限频）的自愈窗口。 */
const RISK_BACKOFF_MS = [1600, 8000, 20000, 40000]

/**
 * 传输层指纹:wreq-js 的 okhttp 模拟（TLS ClientHello + HTTP2 SETTINGS 按 okhttp 复刻）。
 * 得物 WAF 按（设备身份，连接层指纹）维度放行（2026-12-01 实测）：
 * 非 okhttp 指纹（chrome 等）首见即 460「请稍后重试」快拒（HTTP 401 壳，~100ms，
 * 请求体不参与判别）；okhttp 指纹重新生成的请求直接 200。okhttp_3.11 实测持续 460，勿用。
 */
export const BROWSER = 'okhttp_4.12' as const

/**
 * 得物请求客户端：纯算签名（newSign / ltk / dhw），27 项请求头按上游 headers.py 的顺序显式给出。
 * 上游：DewuApis/apis/dewu_apis.py + dewu_utils/{headers,params}.py。
 *
 * 2026-12-05 无设备实测（不再依赖模拟器 / 签名桥，见 UPSTREAM「无设备接入」节）：
 * - **cookieToken = duloginToken**（不是空串）：GET 类接口的登录识别读这个头（B6 二分实验），
 *   空值报 7999「游客请登录」；
 * - **POST JSON body 预填 loginToken**（App ad.g 包装类的 builder 语义，loginToken 参与签名
 *   canonical）：漏了它 identity 族 POST 全部 401「签名认证失败」或 7999；
 * - GET 的 canonical 可选「真实 loginToken」（identity GET：rank_words 严格校验，必须带真值；
 *   由 duloginToken 头携带，不进 URL）；
 * - 风控头 sks/skc/skt/adi/stoken 全族**不需要**：user-index / want list / history /
 *   我的评论 / 商品搜索 / 详情 / 分类 / 相似 / 联想词全部纯 Node 200（2026-12-05 实测矩阵），
 *   二分实验（garbage/逐项删除）证明服务端对这些接口不校验该族；唯一例外 rank_words
 *   （keyword hot）服务端校验 App 会话的 dhw 值，纯 Node 过不了 —— 保留走桥（5.12）。
 *
 * 风控红线（2026-11-29 线上实测，勿改）：
 * - 连发间隔 ≥1.2 秒，否则 460 抖动；
 * - code 485 = 要求滑块：交互终端自动走人工兜底（slider-manual.ts 起本地页弹浏览器，
 *   加载网页版控件 pyuntu.js，挑战自取 /captcha/call、提交 /captcha/verify，纯浏览器闭环
 *   → success 自动确认 → 原样重发），非交互报 RISK_CONTROL；
 * - dhw 是部分 POST 的强校验项：会话材料齐全时才带（与上游一致，材料缺失自动跳过）。
 */

/** 会话材料：来自凭证（auth import 导入），缺省的字段为空并跳过对应的头。 */
export interface DewuSession {
  uuid: string
  model: string
  channel: string
  brand: string
  shumeiid: string
  ipvx: string
  /** 92 字符 sz_sk（MMKV），未导入时为 ''。 */
  sk: string
  authToken: string
  duloginToken: string
  /** 会话级材料（导入）；a16/ks 空时 ltk、dhw 跳过。 */
  a16: string
  /** ltk 头里的设备 uuid 段：native(stone) 注册的 android_id。铸造身份里 ≠ uuid（Java 层
   *  spoof 的注册 uuid），导入文件没给时回落 uuid（真机两者相同）。 */
  ltkUuid: string
  ks: Uint8Array
  blk128: Uint8Array
  tbl16: Uint8Array
  insAfter: number[]
  p1: number
  p2: number
}

/** X-Auth-Token 的裸 JWT：响应头或导入文件里可能带 `Bearer ` 前缀，发请求时由 headers() 统一加。 */
export const bareToken = (v: unknown): string => (typeof v === 'string' ? v.trim().replace(/^Bearer\s+/i, '') : '')

const hex = (v: unknown): Uint8Array => (typeof v === 'string' && v ? Uint8Array.from(Buffer.from(v, 'hex')) : new Uint8Array(0))

/** 从凭证取会话材料；游客还没有设备 uuid 时生成一个（随 guest.json 持久化，AGENTS 5.2）。 */
export function loadSession(ctx: HandlerContext): DewuSession {
  const device = (ctx.credential.device ?? {}) as Record<string, unknown>
  const tokens = ctx.credential.scopes.main?.tokens ?? {}
  let uuid = typeof device.uuid === 'string' ? device.uuid : ''
  if (!uuid) {
    uuid = rand.hex(8)
    ctx.credential.device.uuid = uuid
  }
  return {
    uuid,
    model: typeof device.model === 'string' && device.model ? device.model : 'M610BD',
    channel: typeof device.channel === 'string' && device.channel ? device.channel : 'xiaomi',
    brand: typeof device.brand === 'string' && device.brand ? device.brand : 'Xiaomi',
    shumeiid: typeof device.shumeiid === 'string' ? device.shumeiid : '',
    ipvx: typeof device.ipvx === 'string' ? device.ipvx : '',
    sk: typeof device.sk === 'string' ? device.sk : '',
    authToken: bareToken(tokens.auth_token),
    duloginToken: typeof tokens.duloginToken === 'string' ? tokens.duloginToken : '',
    a16: typeof device.a16 === 'string' ? device.a16 : '',
    ltkUuid: typeof device.ltk_uuid === 'string' && device.ltk_uuid ? device.ltk_uuid : uuid,
    ks: hex(device.ks_hex),
    blk128: hex(device.blk128_hex),
    tbl16: hex(device.tbl16_hex),
    insAfter: Array.isArray(device.ins_after) ? (device.ins_after as number[]) : dhw.INS_AFTER,
    p1: typeof device.p1 === 'number' ? device.p1 : 0,
    p2: typeof device.p2 === 'number' ? device.p2 : 0,
  }
}

/** 设备 / 静态头（启动时组装一次，顺序照抄上游 headers.py static_headers）。 */
export function staticHeaders(s: DewuSession): [string, string][] {
  return [
    ['User-Agent', UA],
    ['webua', `Dalvik/2.1.0 (Linux; U; Android 17; ${s.model} Build/CP2A.260824.007)/duapp/6.4.5(android;17)`],
    ['appId', 'duapp'],
    ['dhwapp', 'dewu'],
    ['duv', '6.4.5'],
    ['app_build', '6.4.5.10'],
    ['duchannel', s.channel],
    ['duplatform', 'android'],
    ['dudeviceBrand', s.brand],
    ['dudeviceTrait', s.model],
    ['dudeviceCategory', '0'],
    ['edk', '6C7D61656D61352E6C7D7D7D616C35306A393D3B316C3B3A6D3E6C6B3E6C3F2E6769616C356B6B3F'],
    ['dps', '1'],
    ['emu', '0'],
    ['isRoot', '0'],
    ['isProxy', '0'],
    ['ipvx', s.ipvx],
    ['shumeiid', s.shumeiid],
    ['cookieToken', ''],
    ['humeChannel', ''],
  ]
}

export class DewuClient {
  readonly http: HttpClient
  readonly session: DewuSession
  /** 本次客户端实例内已走过的滑块人工兜底次数（send 内 485 自动重试用）。 */
  private sliderAttempts = 0
  /** 460 自动退避重试进度（send 内防递归；成功/换错后清零）。 */
  private riskRetries = 0
  /** 最近一次响应（auth login 要从 unionLogin 响应头取 X-Auth-Token 的 JWT）。 */
  lastRes: HttpResponse | null = null

  constructor(readonly ctx: HandlerContext) {
    this.http = httpClient(ctx, { browser: BROWSER, os: 'android' })
    this.session = loadSession(ctx)
  }

  /**
   * 每请求动态头：timestamp / SK / X-Auth-Token / duloginToken（+ POST 的 newSign / ltk / dhw）。
   * cookieToken = duloginToken（identity 族的登录识别读它；未登录为空串，与旧行为一致）。
   */
  private headers(method: 'GET' | 'POST', ts: string, identity = false): [string, string][] {
    const s = this.session
    const h = staticHeaders(s)
    // staticHeaders 的 cookieToken 是空串占位，这里覆写为登录 token（GET 登录识别，2026-12-05）
    const cookie = h.findIndex(([k]) => k === 'cookieToken')
    if (cookie >= 0) h[cookie] = ['cookieToken', s.duloginToken]
    h.push(['timestamp', ts])
    h.push(['SK', s.sk])
    h.push(['X-Auth-Token', s.authToken ? `Bearer ${s.authToken}` : ''])
    h.push(['duloginToken', s.duloginToken])
    if (identity) return h
    if (s.a16 && s.ks.length) {
      const l = ltkmod.ltk(ts, s.a16, s.ltkUuid, s.model)
      if (l) h.push(['ltk', l])
    }
    return h
  }

  /** dhw 头：会话材料（ks/blk128/tbl16）齐全才计算，否则跳过。 */
  private dhwFor(canon: string): string | null {
    const s = this.session
    if (!s.ks.length || !s.blk128.length || !s.tbl16.length) return null
    return dhw.dhwFull(canon, s.uuid, { ks: s.ks, blk128: s.blk128, tbl16: s.tbl16 }, s.p1, s.p2, s.insAfter)
  }

  /** JWT 里的账号 userId(解析不出为 ''。滑块兜底传给控件的绑定键之一)。 */
  private jwtUserId(): string {
    const part = this.session.authToken.split('.')[1]
    if (!part) return ''
    try {
      const p = JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) as { userId?: number | string }
      return p?.userId != null ? String(p.userId) : ''
    } catch {
      return ''
    }
  }

  /**
   * GET：newSign 进 query 尾位，头里不带 newSign（wire 14/14 真值）。
   * canonical 的 timestamp 与请求头 timestamp 同值（同一 ts 贯穿）。
   * identity（登录私有数据的 identity GET，如 uhomepage/replies / rank_words）：
   * canonical 的 loginToken 用真实 duloginToken（服务端从 duloginToken 头取值校验；
   * rank_words 严格校验这一点），且不发 ltk/dhw（rank_words 会校验 dhw 值，纯算值被拒）。
   */
  async get(path: string, query: QueryInput = [], host = APP_HOST, opts: { identity?: boolean } = {}): Promise<any> {
    const ts = String(rand.now())
    const canon = queryCanonical(query, ts, this.session.uuid, PLATFORM, V, opts.identity ? this.session.duloginToken : undefined)
    const [sign] = newSignFromCanonical(canon)
    const pairs: [string, string][] = (Array.isArray(query) ? query : Object.entries(query)).map(([k, v]) => [k, String(v)])
    pairs.push(['newSign', sign])
    const headers = this.headers('GET', ts, opts.identity === true)
    if (!opts.identity) {
      const d = this.dhwFor(canon)
      if (d) headers.push(['dhw', d])
    }
    return this.send({ method: 'GET', url: host + path, query: pairs, headers })
  }

  /**
   * POST JSON：newSign/timestamp/platform/v 注入 body（wire 标准形态），头里带 newSign。
   * 2026-12-05 无设备实测：body 还要预填 loginToken（App ad.g 包装类 builder 的语义），
   * 缺了它 identity 族 POST（user-index / want list / entry search 等）401「签名认证失败」。
   */
  async postJson(path: string, body: Record<string, unknown>, host = APP_HOST): Promise<any> {
    const s = this.session
    const signed: Record<string, unknown> = { ...body }
    if (!('loginToken' in signed)) signed['loginToken'] = s.duloginToken
    if (!('timestamp' in signed)) signed['timestamp'] = String(rand.now())
    if (!('platform' in signed)) signed['platform'] = 'android'
    if (!('v' in signed)) signed['v'] = '6.4.5'
    const [sign, canonical] = newSign(signed, s.uuid)
    signed['newSign'] = sign
    const headers = this.headers('POST', String(rand.now()))
    headers.push(['newSign', sign])
    headers.push(['Content-Type', 'application/json'])
    const d = this.dhwFor(canonical)
    if (d) headers.push(['dhw', d])
    return this.send({ method: 'POST', url: host + path, body: compactJson(signed), headers })
  }

  /**
   * POST form（sendCaptcha / privacy_policy_notice 形态）：query 里带 newSign
   * （GET 族公式，canonical 剔除 sign 字段），头里不带 newSign、timestamp 与 canonical 同值。
   * 发码是登录期接口：不发 duloginToken 真值（2026-12-06 线上二分：带真值必 401，
   * 与签名层判据无关——见 signUuid）。cookieToken/X-Auth-Token 不影响，照上游保留。
   *
   * signUuid：canonical 的 uuid 覆写（2026-12-06 晚定案）。发码的签名层判据是
   * 「SK 头反查服务端设备注册表 ↔ canonical uuid 一致」，否则 401「签名认证失败」
   * （与 duloginToken/cookieToken/X-Auth-Token/ltk 头全部无关，expb 四形态矩阵实证）。
   * SK 的注册 uuid 客户端无从知道：真机导出的材料里注册 uuid = uuid；铸造/别名
   * 身份若 SK 借自其他设备，传 send_uuid。privacy_policy_notice 等非登录 form
   * 不受影响（不传即用 session.uuid）。
   */
  async postForm(
    path: string,
    form: [string, Scalar][],
    host = APP_HOST,
    opts: { dhw?: boolean; signUuid?: string } = {},
  ): Promise<any> {
    const ts = String(rand.now())
    const q = form.filter(([k]) => k !== 'sign' && k !== 'newSign')
    const [sign] = newSignQuery(q, ts, opts.signUuid ?? this.session.uuid)
    const url = `${host}${path}?newSign=${sign}`
    const headers = this.headers('GET', ts)
    const du = headers.findIndex(([k]) => k === 'duloginToken')
    if (du >= 0) headers[du] = ['duloginToken', '']
    // 上游 send_captcha 不带 dhw（privacy_policy_notice 带）
    const d = opts.dhw === false ? null : this.dhwFor(queryCanonical(q, ts, this.session.uuid))
    if (d) headers.push(['dhw', d])
    return this.send({ method: 'POST', url, form, headers })
  }

  /** 发送并检查业务码：200 成功；401 登录墙；460 风控限频；485 滑块；其余 UPSTREAM。 */
  async send(req: Parameters<HttpClient['request']>[0]): Promise<any> {
    const res = await this.http.request({ ...req, cookies: false })
    this.lastRes = res
    // 文本只读一次（Response.body 是一次性流）：403 的设备层识别要看原文，非 JSON 时也要报准
    const text = await res.text()
    let body: any = null
    try {
      body = jsonLoads(text)
    } catch {
      // 非 JSON：下面按状态码与原文判断（设备层 403 页面），否则报 UPSTREAM
    }
    // 403「设备环境异常」（设备层风控，优先级最高——高于 401 签名层；连发探测触发，静置
    // ~3 小时自愈，见 UPSTREAM「2026-12-06」）：当前会话的设备被拉黑。只加识别与标记
    // hook（msg 精确匹配，不动签名公式）：池里这套材料标记 cooldown（auth rotate 会跳过），
    // 请求本身不重发——换设备是 auth rotate 的事。标记失败不影响报错。识别放在 401 /
    // 非 JSON 之前：WAF 可能用 HTML 页返回 403，设备层判据只看 403 + 原文精确匹配。
    const msg = String(body?.msg ?? body?.message ?? '')
    const blocked = (res.status === 403 || body?.code === 403 || String(body?.code) === '403') && (msg === '设备环境异常' || (!body && text.includes('设备环境异常')))
    if (blocked) {
      await import('./profile.js')
        .then((m) => m.markDeviceCooldown(this.session.uuid, this.ctx))
        .catch(() => {})
      throw new CatbusError('RISK_CONTROL', '设备环境异常：当前设备被风控拉黑，静置约 3 小时自愈', {
        hint: '设备层风控优先级最高，等冷却结束再试；或换设备：catbus dewu auth rotate（池里其他设备可用时）。catbus dewu auth pool 看各设备的健康状态',
        detail: { kind: 'blocked', code: 403, uuid: this.session.uuid },
      })
    }
    if (!body) {
      throw new CatbusError('UPSTREAM', `得物返回的不是 JSON（HTTP ${res.status}）`, { detail: { status: res.status } })
    }
    const code = body?.code
    if (code === 200 || code === '200') {
      this.riskRetries = 0
      return body
    }
    // 460 = WAF 边缘按（连接层指纹，设备身份）快拒（2026-12-01 db 实测：dlb2.0 多桶状态
    // 不一致，同形态背靠背重发大概率换到健康桶 → 立即重试，不重算签名不换材料）。
    // 2026-12-03 活体实测：unionLogin 等端点还有"瞬时 460"形态（几分钟内自愈），单次快重试
    // 不够 —— 退避四次跨 ~70s；仍 460 说明该身份在端点被打热（小时级冷却），抛 RISK_CONTROL。
    if ((code === 460 || code === '460') && this.riskRetries < RISK_BACKOFF_MS.length) {
      const wait = RISK_BACKOFF_MS[this.riskRetries++]
      await rand.sleep(wait, this.ctx.signal)
      return this.send(req)
    }
    this.riskRetries = 0
    if (code === 401 || code === '401') {
      // 登录两条路：auth login 短信验证码需要设备材料（uuid+sz_sk 绑定，服务端校验）；
      // 完整会话材料（含 ltk/dhw）走 auth import
      if (isGuest(this.ctx)) {
        throw new CatbusError('AUTH_REQUIRED', msg || '需要会话材料', {
          hint: 'catbus dewu auth import <session-live.json>（设备一次导出，签名材料前置）或 catbus dewu auth login --phone <手机号>（短信验证码，需先 auth import）',
          detail: { code },
        })
      }
      // 401 既可能是 JWT 失效，也可能是签名认证失败（uuid 与 sz_sk 不绑定），业务码和原文放 detail 便于区分
      throw new CatbusError('AUTH_EXPIRED', msg || `账号 ${this.ctx.account} 的登录态已失效`, {
        hint: `catbus dewu auth login --phone <手机号> -a ${this.ctx.account}（需设备材料）或重新 auth import`,
        detail: { code, msg: msg || null },
      })
    }
    if (code === 460 || code === '460') {
      throw new CatbusError('RISK_CONTROL', msg || '请稍后重试', {
        hint: '得物风控：连接层指纹或设备身份未过 WAF（2026-12-01 实测：传输层已固定 okhttp 指纹，460 多为该身份被端点拉黑，静置数分钟到数小时自愈；连续请求间隔 ≥1.2 秒）。短信登录遇此错误时中间态已保存，稍后用 auth login --code <验证码> 补完即可，不必重新登录',
        detail: { kind: 'rate_limit', code: 460 },
      })
    }
    if (code === 485 || code === '485') {
      const data = body?.data && typeof body.data === 'object' ? (body.data as Record<string, unknown>) : {}
      const sessionId = typeof data.sessionId === 'string' ? data.sessionId : ''
      // 人工兜底（AGENTS 6.4，形态对齐 B 站 geetest-manual）：交互终端自动起兜底页并弹浏览器，
      // 页面加载得物网页版原版滑块控件（pyuntu.js，H5 控件自带挑战获取 /captcha/call 与提交
      // /captcha/verify，端点已闭合，浏览器里拖一下即可，信封/轨迹/签名全在控件内部）——
      // 控件 success 自动确认，CLI 原样重发 —— 滑块通过后服务端把可信状态绑到上下文，
      // 不带新参数（协议见 ../dewu-slider-protocol.md §6）。
      if (sessionId && interactive() && this.sliderAttempts < SLIDER_RETRIES && this.ctx.signal && !this.ctx.signal.aborted) {
        this.sliderAttempts++
        const s = await serveSliderManual(sessionId, {
          signal: this.ctx.signal,
          challenge: data,
          open: true,
          tokens: {
            duToken: this.session.duloginToken,
            'X-Auth-Token': this.session.authToken,
            // 服务端把「滑块通过」绑定到这些键上,必须与重发请求的头同源(2026-12-03 活体实测:
            // 传空时 verify 成功但重发仍 485)
            sumei: this.session.shumeiid,
            userId: this.jwtUserId(),
          },
        })
        const line = `得物要求滑块验证：请在弹出的浏览器页面里拖动滑块完成（${s.url}，${SLIDER_TIMEOUT} 秒内）`
        showLink(s.url, line, line)
        try {
          await s.done
        } finally {
          await s.close()
        }
        // 重发节流：连发间隔 ≥1.2 秒是风控红线，放宽到 1.6 秒
        await rand.sleep(1600, this.ctx.signal)
        return this.send(req)
      }
      throw new CatbusError('RISK_CONTROL', msg || '需要滑块验证', {
        hint: sessionId
          ? '得物要求滑块人机验证：交互终端会自动弹出浏览器兜底页（网页版滑块控件，拖一下即可）；非交互终端或反复出现时，检查请求环境是否被风控，协议见 src/platforms/dewu/dewu-slider-protocol.md'
          : '得物要求滑块人机验证，但响应未带 sessionId，无法走人工兜底；协议见 src/platforms/dewu/dewu-slider-protocol.md',
        detail: { kind: 'captcha', code: 485, sessionId: sessionId || null },
      })
    }
    throw new CatbusError('UPSTREAM', msg || `得物返回业务码 ${code}`, { detail: { code: code ?? null, response: body } })
  }
}
