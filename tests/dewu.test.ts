import { existsSync, mkdirSync, readFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readCredential, writeCredential } from '../src/core/auth-store.js'
import { fakeResponse, mockSender, type PreparedRequest } from '../src/core/http.js'
import * as rand from '../src/core/rand.js'
import { parseQsl } from '../src/core/py.js'
import * as dhw from '../src/platforms/dewu/app/dhw.js'
import * as ltk from '../src/platforms/dewu/app/ltk.js'
import * as sign from '../src/platforms/dewu/app/sign.js'
import { cli, useTempHome } from './helpers.js'
import { mintedToSession, sys, unionLoginToken } from '../src/platforms/dewu/app/profile.js'
import { setLoginUi } from '../src/core/login.js'

/**
 * 得物（dewu，app 端）。签名对拍分两层：
 * - 合成真值（tests/golden/dewu/，scripts/golden/dewu/gen.py 用上游 DewuApis 的 Python 生成）
 *   进公开仓库——上游语料里有设备 uuid / JWT / 会话材料 / 手机号，不进公开仓库；
 * - 真实 wire 语料的逐字节对拍在下面的 wire 组里做：本机有 DewuApis（DEWUAPIS_HOME）时运行，
 *   CI 上跳过。
 */

const golden = (name: string) => JSON.parse(readFileSync(new URL(`./golden/dewu/${name}.json`, import.meta.url), 'utf8'))
const fixture = (name: string) => readFileSync(join(import.meta.dirname, 'fixtures/dewu', name), 'utf8')
const buf = (hexs: string) => Uint8Array.from(Buffer.from(hexs, 'hex'))

const NOW = new Date('2026-11-29T12:00:00+08:00').getTime()

/** 合成的会话材料（与 gen.py 的合成 uuid 同源；不是任何真实设备的数据）。 */
const UUID = 'f13a7c2e9b04d5a8'
const MODEL = 'M610BD'

/** 合成 JWT（结构真实、claims 是假的）。 */
const syntheticJwt = (claims: object) => {
  const enc = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url')
  return `${enc({ alg: 'RS256', typ: 'JWT' })}.${enc(claims)}.sig`
}

const sessionJson = (overrides: Record<string, unknown> = {}) =>
  JSON.stringify({
    uuid: UUID,
    model: MODEL,
    sk: 'S'.repeat(92),
    a16: '0123456789abcdef',
    ks_hex: 'aa'.repeat(131),
    blk128_hex: 'bb'.repeat(128),
    tbl16_hex: 'cc'.repeat(16),
    q_hex: 'dfe1f4b0fb942c37',
    ins_after: [7, 10, 16, 21],
    p1: 305419896,
    p2: 2290649224,
    auth_token: syntheticJwt({ iss: UUID, sub: UUID, exp: 1827466990, isGuest: true, userId: 2986078697 }),
    duloginToken: '',
    ...overrides,
  })

describe('dewu 签名（合成对拍，上游 Python 作 oracle）', () => {
  it('newSign GET：14 条逐字节', () => {
    for (const p of golden('newsign-get')) {
      const [s, canon, b64] = sign.newSignQuery(p.query, p.ts, p.uuid)
      expect([s, canon, b64], JSON.stringify(p.query)).toEqual([p.newSign, p.canonical, p.b64])
    }
  })

  it('newSign POST：3 条逐字节（嵌套 abTest 归一、extMap、布尔、浮点）', () => {
    for (const p of golden('newsign-post')) {
      const [s, canon, b64] = sign.newSign(p.body, p.uuid)
      expect([s, canon, b64], JSON.stringify(Object.keys(p.body))).toEqual([p.newSign, p.canonical, p.b64])
    }
  })

  it('sendCaptcha 的 sign（tag594）：15 组', () => {
    for (const p of golden('sign594')) {
      const { formSign } = sign
      expect(formSign(p.map, undefined, p.uuid), JSON.stringify(p.map)).toBe(p.sign)
    }
  })

  it('mobile / userName：AES-128-ECB 加盐（不是 MD5），空串退化 _1', () => {
    const fix = golden('mobile')
    for (const [phone, want] of Object.entries(fix)) expect(sign.mobileCipher(phone), phone).toBe(want)
  })

  it('ltk：40×40 线性变换 14 组 + b62 边界', () => {
    const g = golden('ltk')
    for (const p of g.transform) expect(ltk.transform(p.cat40)).toBe(p.trn40)
    for (const p of g.b62) expect(ltk.b62(BigInt(p.n), p.minlen)).toBe(p.b62)
  })

  it('ltk：CAT 拼接（b62 段 + N64）与第 41 位查表', () => {
    // 用注入的 z1 表（真实表只收线上前缀，合成输入命中不了）：验证 b62 段拼接、N64 与查表逻辑
    const a16 = '0123456789abcdef'
    const ts = 1795824500000
    const cat =
      ltk.b62(BigInt('0x' + a16), 11) +
      ltk.b62(BigInt(String(ts)), 7) +
      ltk.b62(ltk.n64(MODEL, ts), 11) +
      ltk.b62(BigInt('0x' + UUID), 11)
    const trn = ltk.transform(cat)
    expect(ltk.ltk(ts, a16, UUID, MODEL, { [trn.slice(0, 12)]: 'X' })).toBe(trn + 'X')
    // 查不到的 TRN 前缀 → ltk 跳过（null），由调用方不发 ltk 头
    expect(ltk.ltk(ts, a16, UUID, MODEL, {})).toBeNull()
    // N64 与会话态无关：md5(model+str(ts))[8:16] 大端
    const want = BigInt('0x' + createHash('md5').update(MODEL + String(ts)).digest().subarray(8, 16).toString('hex'))
    expect(ltk.n64(MODEL, ts)).toBe(want)
  })

  it('dhw：4 条全链（SM4 型 32 轮变体 + nibble 插 0 + ks 异或）', () => {
    for (const p of golden('dhw')) {
      const out = dhw.dhwFull(p.canon, p.uuid, { ks: buf(p.ks_hex), blk128: buf(p.blk128_hex), tbl16: buf(p.tbl16_hex) }, p.p1, p.p2, p.ins_after)
      expect(out).toBe(p.dhw)
      expect(out.length).toBe(52)
      expect(out[25]).toBe('5')
    }
  })

  it('dhw：wordrev 往返', () => {
    const r = dhw.wordrev(dhw.wordrev(Uint8Array.from([0, 1, 2, 3, 4, 5, 6, 7])))
    expect([...r]).toEqual([0, 1, 2, 3, 4, 5, 6, 7])
  })

  it('canonical：URL query 拆解与空值保留', () => {
    const canon = sign.queryCanonical({ scenes: '0' }, '1795932922284', UUID)
    expect(canon).toBe('loginTokenplatformandroidscenes0timestamp1795932922284uuid' + UUID + 'v6.4.5')
    const fromUrl = sign.queryCanonical(sign.queryOfUrl('https://app.dewu.com/x?scenes=0&newSign=abc'), '1795932922284', UUID)
    expect(fromUrl).toBe(canon)
    expect(sign.newSignFromCanonical(canon)[0]).toMatch(/^[0-9a-f]{32}$/)
  })
})

// ---- 命令与请求装配（离线，mockSender 回放） ----

describe('dewu 命令（app 端）', () => {
  useTempHome()
  let restoreClock: () => void
  let restoreSender: (() => void) | undefined

  beforeEach(() => {
    restoreClock = rand.deterministic({ now: NOW })
  })

  afterEach(() => {
    restoreSender?.()
    restoreSender = undefined
    restoreClock()
  })

  const json = (body: string, status = 200) => fakeResponse(body, { status, headers: [['content-type', 'application/json']] })

  const mock = (routes: Record<string, (p: PreparedRequest) => unknown> = {}) => {
    const calls: PreparedRequest[] = []
    restoreSender = mockSender((p) => {
      calls.push(p)
      const path = new URL(p.url).pathname
      const route = routes[path]
      if (!route) throw new Error(`未录制的请求：${path}`)
      return route(p) as never
    })
    return calls
  }

  it('feed list：POST ice/shopping，27 项头按上游顺序，newSign 在 body，缺会话材料时无 ltk/dhw', async () => {
    const calls = mock({ '/api/v1/app/index/ice/shopping': () => json(fixture('ice_shopping.json')) })
    const r = await cli('dewu', 'feed', 'list')
    expect(r.code).toBe(0)
    expect(r.env).toMatchObject({ ok: true, platform: 'dewu', endpoint: 'app', resource: 'feed', action: 'list', account: 'guest' })
    const c = calls[0]!
    expect(c.method).toBe('POST')
    expect(c.url).toBe('https://app.dewu.com/api/v1/app/index/ice/shopping')
    const names = c.headers.map(([k]) => k)
    expect(names.slice(0, 20)).toEqual([
      'User-Agent', 'webua', 'appId', 'dhwapp', 'duv', 'app_build', 'duchannel', 'duplatform',
      'dudeviceBrand', 'dudeviceTrait', 'dudeviceCategory', 'edk', 'dps', 'emu', 'isRoot', 'isProxy',
      'ipvx', 'shumeiid', 'cookieToken', 'humeChannel',
    ])
    expect(names).toEqual(['User-Agent', 'webua', 'appId', 'dhwapp', 'duv', 'app_build', 'duchannel', 'duplatform',
      'dudeviceBrand', 'dudeviceTrait', 'dudeviceCategory', 'edk', 'dps', 'emu', 'isRoot', 'isProxy',
      'ipvx', 'shumeiid', 'cookieToken', 'humeChannel', 'timestamp', 'SK', 'X-Auth-Token', 'duloginToken', 'newSign', 'Content-Type'])
    const byName = Object.fromEntries(c.headers)
    expect(byName['User-Agent']).toBe('duapp/6.4.5(android;17)')
    expect(byName.timestamp).toBe(String(NOW))
    expect(byName.SK).toBe('')
    expect(byName['X-Auth-Token']).toBe('')
    // 游客设备 uuid 自动生成，头 / body / canonical 一致
    const body = JSON.parse(String(c.body))
    expect(Object.keys(body)).toEqual([
      'abTest', 'activeStatus', 'customerState', 'extInfo', 'extMap', 'homeVersion', 'isHideModel',
      'lastBrandingId', 'lastId', 'limit', 'loginToken', 'newbieType', 'platform', 'refreshFlag',
      'timestamp', 'v', 'newSign',
    ])
    expect(body.lastId).toBe('1')
    expect(body.limit).toBe(20)
    expect(body.newSign).toMatch(/^[0-9a-f]{32}$/)
    // 头里没有 newSign/ltk/dhw（GET 族才进 query；会话材料缺失时 ltk/dhw 跳过）
    expect(names).not.toContain('ltk')
    expect(names).not.toContain('dhw')
    expect(c.cookies).toEqual([])
    // 设备 uuid 已写进 guest.json
    const guest = await readCredential('dewu', 'app', 'guest')
    expect(guest?.device.uuid).toMatch(/^[0-9a-f]{16}$/)
  })

  it('feed list：归一化为 Item（kind goods），游标取 data.lastId', async () => {
    mock({ '/api/v1/app/index/ice/shopping': () => json(fixture('ice_shopping.json')) })
    const r = await cli('dewu', 'feed', 'list')
    expect(r.env.page).toEqual({ cursor: '5732410', has_more: true })
    expect(r.env.data).toHaveLength(3)
    expect(r.env.data[0]).toEqual({
      id: '100255',
      kind: 'goods',
      url: 'https://www.dewu.com/router/goods/Index?productId=100255',
      title: 'Nike Dunk Low Retro White Black Panda 熊猫 板鞋',
      text: null,
      author: null,
      created_at: null,
      cover: 'https://img.dewu.com/dewu/test/cover-1.jpg',
      media: [expect.objectContaining({ type: 'image', url: 'https://img.dewu.com/dewu/test/cover-1.jpg' })],
      stats: { views: null, likes: 12000, comments: 4321, collects: null, shares: null },
      price: { amount: 359, currency: 'CNY' },
      status: null,
    })
    expect(r.env.data[2].cover).toBe('https://img.dewu.com/dewu/test/cover-3.jpg')
    expect(r.env.data[2].price).toEqual({ amount: 269.5, currency: 'CNY' })
  })

  it('feed list：hotList 实拍结构（product/extMap 内嵌）归一化', async () => {
    mock({ '/api/v1/app/index/ice/shopping': () => json(fixture('ice_shopping_logged.json')) })
    const r = await cli('dewu', 'feed', 'list')
    expect(r.code).toBe(0)
    expect(r.env.page).toEqual({ cursor: '2', has_more: true })
    expect(r.env.data).toHaveLength(1)
    const it0 = r.env.data[0]
    expect(it0).toMatchObject({
      id: '105968279',
      kind: 'goods',
      url: 'https://www.dewu.com/router/goods/Index?productId=105968279',
      title: '金大福 【羊年限定】萌羊迎福 转运珠可爱萌趣轻奢精致生肖羊十二本命年手工编织绳招',
      cover: 'https://cdn.poizon.com/pro-img/origin-img/xxx.jpg',
      price: { amount: 799, currency: 'CNY' },
    })
    // 卖点时间进 created_at(sellDate,2026-11-15)
    expect(it0.created_at).toContain('2026-11-15')
  })

  it('feed list 翻页：--cursor 作为 lastId；没有下一页时 has_more false', async () => {
    const calls = mock({
      '/api/v1/app/index/ice/shopping': (p) => {
        const body = JSON.parse(String(p.body))
        return json(body.lastId === '1' ? fixture('ice_shopping.json') : fixture('ice_shopping_p2.json'))
      },
    })
    const r = await cli('dewu', 'feed', 'list', '--all')
    expect(r.code).toBe(0)
    expect(r.env.data).toHaveLength(4)
    const lastIds = calls.map((c) => JSON.parse(String(c.body)).lastId)
    expect(lastIds).toEqual(['1', '5732410'])
  })

  it('feed list --kind hot：UNSUPPORTED（得物只有推荐流）', async () => {
    const r = await cli('dewu', 'feed', 'list', '--kind', 'hot')
    expect(r.code).toBe(2)
    expect(r.env.error.code).toBe('UNSUPPORTED')
  })

  it('业务码 460 → RISK_CONTROL（rate_limit）；485 → RISK_CONTROL（滑块）', async () => {
    mock({ '/api/v1/app/index/ice/shopping': () => json('{"code":460,"msg":"请稍后重试"}') })
    const r = await cli('dewu', 'feed', 'list')
    expect(r.code).toBe(5)
    expect(r.env.error).toMatchObject({ code: 'RISK_CONTROL', detail: { kind: 'rate_limit', code: 460 } })
    expect(r.env.error.hint).toContain('1.2')
    restoreSender!()
    mock({ '/api/v1/app/index/ice/shopping': () => json('{"code":485,"msg":"请完成安全验证","data":{"sessionId":"abc"}}') })
    const r2 = await cli('dewu', 'feed', 'list')
    expect(r2.code).toBe(5)
    expect(r2.env.error).toMatchObject({ code: 'RISK_CONTROL', detail: { kind: 'captcha', code: 485, sessionId: 'abc' } })
  })

  it('业务码 460 瞬时：退避重发后放行（2026-12-03 unionLogin 活体形态）', async () => {
    let n = 0
    mock({
      '/api/v1/app/index/ice/shopping': () => {
        n++
        return json(n === 1 ? '{"code":460,"msg":"请稍后重试"}' : fixture('ice_shopping.json'))
      },
    })
    const r = await cli('dewu', 'feed', 'list')
    expect(r.code).toBe(0)
    expect(r.env.data).toHaveLength(3)
    // 退避表 [1.6s,8s,20s,40s]:第一次 460 → 第二次 200,只消耗一次退避
    expect(n).toBe(2)
  })

  it('业务码 460 打满退避表：报 RISK_CONTROL,hint 提示 --code 可补完', async () => {
    let n = 0
    mock({
      '/api/v1/app/index/ice/shopping': () => {
        n++
        return json('{"code":460,"msg":"请稍后重试"}')
      },
    })
    const r = await cli('dewu', 'feed', 'list')
    expect(r.env.error).toMatchObject({ code: 'RISK_CONTROL', detail: { kind: 'rate_limit', code: 460 } })
    expect(r.env.error.hint).toContain('--code')
    expect(n).toBe(5) // 首发 + 4 次退避重发
  })

  it('业务码 485 + 交互终端：自动起滑块人工兜底指引页，确认后原样重发放行', async () => {
    let n = 0
    const calls = mock({
      '/api/v1/app/index/ice/shopping': () => {
        n++
        return json(n === 1 ? '{"code":485,"msg":"请完成安全验证","data":{"sessionId":"abc"}}' : fixture('ice_shopping.json'))
      },
    })
    const undo = setLoginUi({
      interactive: true,
      signal: new AbortController().signal,
      qrcode() {},
      link(url: string) {
        // 指引页一起来就「确认完成」，模拟用户在设备上完成滑块后点确认
        void fetch(`${url}/done`, { method: 'POST' })
      },
      prompt: async () => '',
    })
    try {
      const r = await cli('dewu', 'feed', 'list')
      expect(r.code).toBe(0)
      expect(r.env).toMatchObject({ ok: true, platform: 'dewu' })
      expect(r.env.data).toHaveLength(3)
    } finally {
      undo()
    }
    expect(n).toBe(2)
    // 两次请求完全一致（原样重发，不带新参数）
    expect(JSON.stringify(calls[0])).toBe(JSON.stringify(calls[1]))
  })

  it('业务码 401：游客 → AUTH_REQUIRED，hint 指向 auth import', async () => {
    mock({ '/api/v1/app/index/ice/shopping': () => json('{"code":401,"msg":"请先登录"}') })
    const r = await cli('dewu', 'feed', 'list')
    expect(r.code).toBe(3)
    expect(r.env.error.code).toBe('AUTH_REQUIRED')
    expect(r.env.error.hint).toContain('catbus dewu auth import')
  })

  it('auth login：短信验证码登录 → sendCaptcha → unionLogin → JWT/duloginToken 落盘（method=sms）', async () => {
    const payload = Buffer.from(
      JSON.stringify({ userId: 2985655707, uuid: UUID, userName: '得物er-TEST', isGuest: false, exp: Math.floor(NOW / 1000) + 365 * 86400 }),
    ).toString('base64url')
    const jwt = `eyJhbGciOiJIUzI1NiJ9.${payload}.sig`
    // 签名材料前置（uuid+sz_sk 绑定校验）：裸游客过不了服务端签名层
    const dir = mkdtempSync(join(tmpdir(), 'dewu-test-'))
    writeFileSync(join(dir, 's.json'), sessionJson())
    await cli('dewu', 'auth', 'import', join(dir, 's.json'))
    rmSync(dir, { recursive: true, force: true })
    const calls = mock({
      '/api/v1/app/user/ice/user/sendCaptcha': () => json('{"code":200,"msg":"成功","data":{}}'),
      '/api/v1/app/user_core/users/unionLogin': () =>
        fakeResponse('{"code":200,"msg":"成功","data":{"loginToken":"du-token-xyz"}}', {
          headers: [['content-type', 'application/json'], ['X-Auth-Token', jwt]],
        }),
    })
    const undo = setLoginUi({
      interactive: true,
      signal: new AbortController().signal,
      qrcode() {},
      link() {},
      prompt: async (q) => (q.includes('验证码') ? '123456' : '13800000000'),
    })
    try {
      const r = await cli('dewu', 'auth', 'login', '--phone', '13800000000')
      expect(r.code).toBe(0)
      expect(r.env.data.user).toMatchObject({ id: '2985655707', name: '得物er-TEST' })
      expect(r.env.data.method).toBe('sms')
    } finally {
      undo()
    }
    // 两个接口各一次；userName 是 AES 加盐值（不是明文手机号也不是 MD5）
    expect(calls.map((c) => new URL(c.url).pathname)).toEqual([
      '/api/v1/app/user/ice/user/sendCaptcha',
      '/api/v1/app/user_core/users/unionLogin',
    ])
    const loginBody = JSON.parse(String(calls[1]!.body))
    expect(loginBody).toMatchObject({ code: '123456', type: 'code', cipherParam: 'userName' })
    expect(loginBody.userName).not.toBe('13800000000')
    expect(loginBody.userName).toMatch(/_1$/)
    const saved = await readCredential('dewu', 'app', 'default')
    expect(saved?.method).toBe('sms')
    expect(saved?.scopes.main.tokens.auth_token).toBe(jwt)
    expect(saved?.scopes.main.tokens.duloginToken).toBe('du-token-xyz')
    // 登录态沿用 guest 的设备材料（uuid 不变，服务端把 JWT 绑到同一设备上下文）
    expect(saved?.device.uuid).toBe(UUID)
    // auth status 不发在线请求，直接读落盘凭证
    const st = await cli('dewu', 'auth', 'status')
    expect(st.env.data).toMatchObject({ logged_in: true, user: { id: '2985655707', name: '得物er-TEST' } })
  })

  it('unionLogin 的 duloginToken：优先 data.loginInfo.loginToken（SocialModel），兼容 data.loginToken', () => {
    expect(unionLoginToken({ data: { loginInfo: { loginToken: 'nested' }, loginToken: 'flat' } })).toBe('nested')
    expect(unionLoginToken({ data: { loginToken: 'flat' } })).toBe('flat')
    expect(unionLoginToken({ data: {} })).toBe('')
    expect(unionLoginToken({})).toBe('')
  })

  it('auth logout 后 auth login 免重导：设备材料从本机设备库回填', async () => {
    const payload = Buffer.from(
      JSON.stringify({ userId: 2985655707, uuid: UUID, userName: '得物er-TEST', isGuest: false, exp: Math.floor(NOW / 1000) + 365 * 86400 }),
    ).toString('base64url')
    const jwt = `eyJhbGciOiJIUzI1NiJ9.${payload}.sig`
    // 1) import:材料入账号凭证,同时入本机设备库
    const dir = mkdtempSync(join(tmpdir(), 'dewu-test-'))
    writeFileSync(join(dir, 's.json'), sessionJson())
    await cli('dewu', 'auth', 'import', join(dir, 's.json'))
    rmSync(dir, { recursive: true, force: true })
    // 2) logout:凭证删除,设备材料应已存进设备库
    const lo = await cli('dewu', 'auth', 'logout')
    expect(lo.code).toBe(0)
    expect(await readCredential('dewu', 'app', 'default')).toBeNull()
    expect(existsSync(join(process.env.CATBUS_HOME!, 'cache/dewu/app-device-pool.json'))).toBe(true)
    // 3) 不重新 import 直接登录:预检从设备库回填
    const calls = mock({
      '/api/v1/app/user/ice/user/sendCaptcha': () => json('{"code":200,"msg":"成功","data":{}}'),
      '/api/v1/app/user_core/users/unionLogin': () =>
        fakeResponse('{"code":200,"msg":"成功","data":{"loginToken":"du-token-xyz"}}', {
          headers: [['content-type', 'application/json'], ['X-Auth-Token', jwt]],
        }),
    })
    const undo = setLoginUi({
      interactive: true,
      signal: new AbortController().signal,
      qrcode() {},
      link() {},
      prompt: async (q) => (q.includes('验证码') ? '123456' : '13800000000'),
    })
    try {
      const r = await cli('dewu', 'auth', 'login', '--phone', '13800000000')
      expect(r.code).toBe(0)
      expect(r.env.data.method).toBe('sms')
    } finally {
      undo()
    }
    // 发码带上了回填的设备签名材料(SK 头非空)
    const sendBody = calls[0]!
    expect(sendBody.headers.find(([k]) => k === 'SK')?.[1]).toBeTruthy()
    const saved = await readCredential('dewu', 'app', 'default')
    expect(saved?.device.uuid).toBe(UUID)
    expect(saved?.device.sk).toBeTruthy()
    expect(saved?.method).toBe('sms')
  })

  const importedDefault = async (claims: object = { userId: 2985655707, uuid: UUID, userName: '得物er-TEST', isGuest: false, exp: Math.floor(NOW / 1000) + 365 * 86400 }) => {
    const jwt = syntheticJwt(claims)
    const dir = mkdtempSync(join(tmpdir(), 'dewu-test-'))
    writeFileSync(join(dir, 's.json'), sessionJson({ auth_token: jwt }))
    await cli('dewu', 'auth', 'import', join(dir, 's.json'))
    rmSync(dir, { recursive: true, force: true })
    return jwt
  }

  let restoreFetch: (() => void) | undefined
  afterEach(() => {
    restoreFetch?.()
    restoreFetch = undefined
  })

  /** 纯 Node 路径的测试：stub 全局 fetch 一律抛错 —— 所有平台请求必须经 mock() 的假 sender。 */
  const stubFetchRefuseAll = () => {
    const orig = globalThis.fetch
    globalThis.fetch = (async (input: any) => {
      throw new Error(`不应走桥：${String(input)}`)
    }) as typeof fetch
    return () => {
      globalThis.fetch = orig
    }
  }

  it('user get me：纯 Node POST user-index（identity POST），归一化为 User', async () => {
    await importedDefault()
    const du = (await readCredential('dewu', 'app', 'default'))!.scopes.main!.tokens.duloginToken!
    const calls = mock({
      '/api/v1/app/biz-aggregate/me/user-index': (p) => {
        expect(p.method).toBe('POST')
        // 2026-12-05 无设备实测：body 预填 loginToken（App ad.g 语义），头 cookieToken=duloginToken
        const body = JSON.parse(String(p.body))
        expect(body.loginToken).toBe(du)
        expect(body.platform).toBe('android')
        const header = (name: string) => p.headers.find(([k]) => k === name)?.[1]
        expect(header('cookieToken')).toBe(du)
        expect(header('duloginToken')).toBe(du)
        expect(header('sks')).toBeUndefined()
        return json('{"code":200,"msg":"成功","data":{"userId":2985655707,"nickname":"得物er-TEST","avatar":"https://img.dewu.com/a.jpg","signature":"好物分享"}}')
      },
    })
    const r = await cli('dewu', 'user', 'get', 'me', '-a', 'default')
    expect(r.code).toBe(0)
    expect(r.env.data).toMatchObject({ id: '2985655707', name: '得物er-TEST', avatar: 'https://img.dewu.com/a.jpg', bio: '好物分享' })
    expect(calls).toHaveLength(1)
  })

  it('user get：自己的 userId 走 user-index（me 路径）；其他用户纯 Node profile-visit', async () => {
    await importedDefault()
    const calls = mock({
      '/api/v1/app/biz-aggregate/me/user-index': () => json('{"code":200,"data":{"userId":2985655707}}'),
    })
    const byId = await cli('dewu', 'user', 'get', '2985655707', '-a', 'default')
    expect(byId.code).toBe(0)
    // 自己的 userId 走 user-index，没有打 profile-visit
    expect(calls).toHaveLength(1)
    // 其他用户：纯 Node profile-visit
    const calls2 = mock({
      '/sns-user-biz/v1/user/profile-visit': () => json(fixture('profile_visit.json')),
    })
    const other = await cli('dewu', 'user', 'get', '10000001', '-a', 'default')
    expect(other.code).toBe(0)
    expect(other.env.data.id).toBe('10000001')
    expect(calls2).toHaveLength(1)
  })


  // ------------------------------------------------------------ 个人中心第三批（2026-12-05）

  it('user likes：纯 Node GET uhomepage/contents tab=1，归一化 Item[]（App「赞过」页签）', async () => {
    restoreFetch = stubFetchRefuseAll()
    const calls = mock({
      '/sns-rec/v1/uhomepage/contents': (p) => {
        expect(p.url).toContain('userId=10000001')
        expect(new URL(p.url).searchParams.get('tab')).toBe('1')
        return json(fixture('uhomepage_contents_likes.json'))
      },
    })
    const r = await cli('dewu', 'user', 'likes', '10000001', '--limit', '1')
    expect(r.code).toBe(0)
    expect(r.env.data).toHaveLength(1)
    expect(r.env.data[0]).toMatchObject({
      id: '610000001',
      kind: 'image',
      url: 'https://www.dewu.com/trend/610000001',
      title: '测试赞过：城市通勤跑鞋开箱',
      author: { id: '20000002', name: '测试作者乙' },
      created_at: '2026-10-15T01:46:40+08:00',
    })
    expect(r.env.page).toEqual({ cursor: '610000001', has_more: true })
    expect(calls).toHaveLength(1)
  })

  it('user collects：纯 Node GET uhomepage/contents tab=2（App「收藏」页签，收藏的是帖子）', async () => {
    restoreFetch = stubFetchRefuseAll()
    const calls = mock({
      '/sns-rec/v1/uhomepage/contents': (p) => {
        expect(new URL(p.url).searchParams.get('tab')).toBe('2')
        return json(fixture('uhomepage_contents_collects.json'))
      },
    })
    const r = await cli('dewu', 'user', 'collects', '10000001')
    expect(r.code).toBe(0)
    expect(r.env.data[0]).toMatchObject({ id: '620000001', title: '测试收藏：鉴别师的一篇长文' })
    // fixture lastId 为空 → 没有下一页
    expect(r.env.page).toEqual({ cursor: null, has_more: false })
    expect(calls).toHaveLength(1)
  })

  it('user likes / collects：省略 user → me（未登录 AUTH_REQUIRED）', async () => {
    restoreFetch = stubFetchRefuseAll()
    const guest = await cli('dewu', 'user', 'likes')
    expect(guest.code).toBe(3)
    expect(guest.env.error).toMatchObject({ code: 'AUTH_REQUIRED' })
    await importedDefault()
    const calls = mock({
      '/sns-rec/v1/uhomepage/contents': (p) => {
        expect(p.url).toContain('userId=2985655707')
        return json(fixture('uhomepage_contents_likes.json'))
      },
    })
    const r = await cli('dewu', 'user', 'collects', '-a', 'default')
    expect(r.code).toBe(0)
    expect(calls).toHaveLength(1)
  })

  it('want list：纯 Node POST favorite/merge favorite/list，归一化 Item（分→元），无翻页游标', async () => {
    await importedDefault()
    const calls = mock({
      '/api/v1/app/favorite/ice/merge/app/favorite/list': (p) => {
        expect(p.method).toBe('POST')
        expect(JSON.parse(String(p.body))).toHaveProperty('loginToken')
        return json(fixture('favorite_merge_list.json'))
      },
    })
    const r = await cli('dewu', 'want', 'list', '-a', 'default')
    expect(r.code).toBe(0)
    expect(r.env.data).toHaveLength(1)
    expect(r.env.data[0]).toMatchObject({
      id: '107715935',
      kind: 'goods',
      url: 'https://www.dewu.com/router/goods/Index?productId=107715935',
      title: '测试商品：体育卡整盒装 拜仁主题',
      text: '测试规格甲',
      cover: 'https://img.dewu.com/dewu/test/want-logo.png',
      created_at: '2026-12-05T10:09:14+08:00',
    })
    expect(r.env.data[0].price).toEqual({ amount: 399, currency: 'CNY' })
    // 一次取全：page 无游标
    expect(r.env.page).toEqual({ cursor: null, has_more: false })
    expect(calls).toHaveLength(1)
  })

  it('want list：游客 AUTH_REQUIRED（不发平台请求）', async () => {
    const calls = mock({
      '/api/v1/app/favorite/ice/merge/app/favorite/list': () => json('{"code":200,"data":{"response":[]}}'),
    })
    const r = await cli('dewu', 'want', 'list')
    expect(r.code).toBe(3)
    expect(r.env.error).toMatchObject({ code: 'AUTH_REQUIRED' })
    expect(calls).toHaveLength(0)
  })

  it('history list：纯 Node POST sns-footmarks trace/spu-list，摊平按天分组，游标 rowKey；第二页空 + lastId null 结束', async () => {
    await importedDefault()
    const calls = mock({
      '/sns-footmarks/v1/trace/spu-list': (p) => {
        expect(p.method).toBe('POST')
        const body = JSON.parse(String(p.body))
        return json(body.lastId === '' ? fixture('footmarks_spu_list.json') : fixture('footmarks_spu_list_p2.json'))
      },
    })
    const r = await cli('dewu', 'history', 'list', '-a', 'default')
    expect(r.code).toBe(0)
    // 摊平:经常浏览 1 条 + 两个日期组各 1 条（同 spuId 的重复不去重）
    expect(r.env.data).toHaveLength(3)
    expect(r.env.data[0]).toMatchObject({
      id: '105118456',
      kind: 'goods',
      title: '测试商品甲：专业实战篮球鞋',
      cover: 'https://img.dewu.com/dewu/test/foot-a.jpg',
    })
    expect(r.env.data[0].price).toEqual({ amount: 199, currency: 'CNY' })
    expect(r.env.page).toEqual({ cursor: '6075565892000SPU-9223370240459704316', has_more: true })
    // 翻页:第二页空,lastId null → has_more false
    const r2 = await cli('dewu', 'history', 'list', '-a', 'default', '--cursor', '6075565892000SPU-9223370240459704316')
    expect(r2.code).toBe(0)
    expect(r2.env.data).toEqual([])
    expect(r2.env.page).toEqual({ cursor: null, has_more: false })
    expect(calls).toHaveLength(2)
  })

  it('history list：游客 AUTH_REQUIRED', async () => {
    const calls = mock({
      '/sns-footmarks/v1/trace/spu-list': () => json('{"code":200,"data":{"list":[]}}'),
    })
    const r = await cli('dewu', 'history', 'list')
    expect(r.code).toBe(3)
    expect(r.env.error).toMatchObject({ code: 'AUTH_REQUIRED' })
    expect(calls).toHaveLength(0)
  })

  it('comment list 省略参数：纯 Node GET uhomepage/replies（我的评论），identity GET 带真实 loginToken', async () => {
    await importedDefault()
    const du = (await readCredential('dewu', 'app', 'default'))!.scopes.main!.tokens.duloginToken!
    const calls = mock({
      '/sns-rec/v1/uhomepage/replies': (p) => {
        expect(p.method).toBe('GET')
        const q = new URL(p.url).searchParams
        expect(q.get('userId')).toBe('2985655707')
        expect(q.get('type')).toBe('0')
        // URL query 里不出现 loginToken（identity GET 的 loginToken 只在 canonical 与头里）
        expect(q.get('loginToken')).toBeNull()
        const header = (name: string) => p.headers.find(([k]) => k === name)?.[1]
        expect(header('cookieToken')).toBe(du)
        expect(header('duloginToken')).toBe(du)
        expect(header('dhw')).toBeUndefined()
        expect(header('ltk')).toBeUndefined()
        return json(fixture('uhomepage_replies.json'))
      },
    })
    const r = await cli('dewu', 'comment', 'list', '-a', 'default')
    expect(r.code).toBe(0)
    expect(r.env.data).toEqual([])
    expect(r.env.page).toEqual({ cursor: null, has_more: false })
    expect(calls).toHaveLength(1)
  })

  it('comment list 省略参数：未登录 AUTH_REQUIRED（不发平台请求）', async () => {
    const calls = mock({
      '/sns-rec/v1/uhomepage/replies': () => json('{"code":200,"data":{"list":[]}}'),
    })
    const r = await cli('dewu', 'comment', 'list')
    expect(r.code).toBe(3)
    expect(r.env.error).toMatchObject({ code: 'AUTH_REQUIRED' })
    expect(calls).toHaveLength(0)
  })

  it('user get：游客 AUTH_REQUIRED（身份接口 auth required）', async () => {
    const calls = mock({
      '/api/v1/app/biz-aggregate/me/user-index': () => json('{"code":200,"data":{}}'),
    })
    const r = await cli('dewu', 'user', 'get', 'me')
    expect(r.code).toBe(3)
    expect(r.env.error.code).toBe('AUTH_REQUIRED')
    expect(calls).toHaveLength(0)
  })

  // keyword hot：纯 Node identity GET（exp29 W1 实测 200 —— canonical 的 loginToken 用
  // 真实 duloginToken、不发 dhw/ltk），不再依赖签名桥。

  it('keyword hot：纯 Node GET rank_words（identity 形态，canonical 带真实 loginToken）', async () => {
    await importedDefault()
    const calls = mock({
      '/api/v1/app/search/lexicon/v1/rank_words': (p) => {
        const u = new URL(p.url)
        // identity GET：canonical（经 newSign 服务端校验）读真实 loginToken，URL 只带 newSign
        expect([...u.searchParams.keys()]).toEqual(['newSign'])
        return json('{"code":200,"data":{"rankList":[{"rankWords":[{"searchQuery":"球鞋"}]},{"rankWords":[{"searchQuery":"卫衣"}]}]}}')
      },
    })
    const r = await cli('dewu', 'keyword', 'hot', '-a', 'default')
    expect(r.code).toBe(0)
    expect(r.env.data).toEqual([
      { text: '球鞋', heat: null },
      { text: '卫衣', heat: null },
    ])
    expect(calls).toHaveLength(1)
  })

  it('keyword hot：游客 401 → AUTH_REQUIRED（登录私有数据）', async () => {
    mock({ '/api/v1/app/search/lexicon/v1/rank_words': () => json('{"code":401,"msg":"请登录"}') })
    const r = await cli('dewu', 'keyword', 'hot')
    expect(r.code).toBe(3)
    expect(r.env.error).toMatchObject({ code: 'AUTH_REQUIRED' })
  })

  it('keyword hot：460 退避到底 → RISK_CONTROL', async () => {
    await importedDefault()
    mock({ '/api/v1/app/search/lexicon/v1/rank_words': () => json('{"code":460,"msg":"请稍后重试"}') })
    const r = await cli('dewu', 'keyword', 'hot', '-a', 'default')
    expect(r.code).toBe(5)
    expect(r.env.error).toMatchObject({ code: 'RISK_CONTROL', detail: { kind: 'rate_limit', code: 460 } })
  })

  it('user get me：纯 Node（不依赖签名桥）', async () => {
    await importedDefault()
    restoreFetch = stubFetchRefuseAll()
    const calls = mock({
      '/api/v1/app/biz-aggregate/me/user-index': () => json('{"code":200,"data":{"userId":2985655707}}'),
    })
    const r = await cli('dewu', 'user', 'get', 'me', '-a', 'default')
    expect(r.code).toBe(0)
    expect(calls).toHaveLength(1)
  })

  it('web 端 planned：NOT_IMPLEMENTED；未注册的命令 UNSUPPORTED', async () => {
    const web = await cli('dewu', 'feed', 'list', '-e', 'web')
    expect(web.code).toBe(4)
    expect(web.env.error.code).toBe('NOT_IMPLEMENTED')
    const unknown = await cli('dewu', 'user', 'search', 'x')
    expect(unknown.code).toBe(2)
    expect(unknown.env.error.code).toBe('UNSUPPORTED')
  })

  describe('auth login：分步、重登与导入叠加', () => {
    const SEND = '/api/v1/app/user/ice/user/sendCaptcha'
    const LOGIN = '/api/v1/app/user_core/users/unionLogin'
    const PHONE = '13800000000'
    const jwtOf = (extra: object = {}) =>
      syntheticJwt({ userId: 42, userName: '测试用户', isGuest: false, exp: Math.floor(NOW / 1000) + 365 * 86400, ...extra })
    const login = (jwt: string) =>
      mock({
        [SEND]: () => json('{"code":200,"data":{}}'),
        [LOGIN]: () => fakeResponse('{"code":200,"data":{"loginToken":"du-token"}}', { headers: [['content-type', 'application/json'], ['X-Auth-Token', jwt]] }),
        '/api/v1/app/index/ice/shopping': () => json(fixture('ice_shopping.json')),
      })
    const paths = (calls: PreparedRequest[]) => calls.map((c) => new URL(c.url).pathname)
    const header = (c: PreparedRequest, name: string) => c.headers.find(([k]) => k === name)?.[1]
    const saved = async (account = 'default') => (await readCredential('dewu', 'app', account))!
    const importFile = async (overrides: Record<string, unknown> = {}, ...argv: string[]) => {
      const dir = mkdtempSync(join(tmpdir(), 'dewu-test-'))
      try {
        writeFileSync(join(dir, 's.json'), sessionJson(overrides))
        return await cli('dewu', 'auth', 'import', join(dir, 's.json'), ...argv)
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    }
    const asUi = (interactive: boolean) =>
      setLoginUi({ interactive: interactive as true, signal: new AbortController().signal, qrcode() {}, link() {}, prompt: async () => {
        if (!interactive) throw new Error('非交互不应提问')
        return '123456'
      } })
    let undo: () => void
    beforeEach(() => {
      undo = asUi(false)
    })
    afterEach(() => undo())
    const interactiveLogin = async (...argv: string[]) => {
      undo()
      undo = asUi(true)
      return cli('dewu', 'auth', 'login', '--phone', PHONE, ...argv)
    }

    it('非交互：--phone 发码，--code 只提交、不重复发码，两步用同一设备；用完清中间态', async () => {
      await importFile()
      const calls = login(jwtOf())
      const a = await cli('dewu', 'auth', 'login', '--phone', PHONE)
      expect(a.code).toBe(0)
      expect(a.env.data).toEqual({ sent: true, phone: PHONE })
      // 第一步不发登录态：凭证还是 import 的（method 不变、没有 duloginToken）
      expect((await saved()).method).toBe('import')
      expect((await saved()).scopes.main!.tokens.duloginToken ?? '').toBe('')
      const state = JSON.parse(readFileSync(join(process.env.CATBUS_HOME!, 'cache/dewu/sms-app-default.json'), 'utf8')).data
      expect(state).toEqual({ phone: PHONE, uuid: UUID })
      // 换一个随机种子状态：第二步若自己生成 uuid，就会与中间态不同
      rand.hex(8)
      const b = await cli('dewu', 'auth', 'login', '--phone', PHONE, '--code', '123456')
      expect(b.code).toBe(0)
      expect(paths(calls)).toEqual([SEND, LOGIN])
      const body = JSON.parse(String(calls[1]!.body))
      const { newSign, ...unsigned } = body
      expect(newSign).toBe(sign.newSign(unsigned, state.uuid)[0])
      expect((await saved()).device.uuid).toBe(state.uuid)
      const again = await cli('dewu', 'auth', 'login', '--code', '123456')
      expect(again.env.error.code).toBe('USAGE')
      expect(calls).toHaveLength(2)
    })

    it('验证码失败：保留中间态，可以再试；格式不对不发请求', async () => {
      await importFile()
      login(jwtOf())
      await cli('dewu', 'auth', 'login', '--phone', PHONE)
      restoreSender!()
      const calls = mock({ [LOGIN]: () => json('{"code":1001,"msg":"验证码错误"}') })
      expect((await cli('dewu', 'auth', 'login', '--code', 'abc')).env.error.code).toBe('USAGE')
      expect(calls).toHaveLength(0)
      expect((await cli('dewu', 'auth', 'login', '--code', '000000')).env.error.code).toBe('UPSTREAM')
      restoreSender!()
      login(jwtOf())
      expect((await cli('dewu', 'auth', 'login', '--code', '123456')).code).toBe(0)
    })

    it('非交互：没有 --phone、手机号格式不对都报 USAGE，不发请求', async () => {
      await importFile()
      const calls = login(jwtOf())
      expect((await cli('dewu', 'auth', 'login')).env.error.code).toBe('USAGE')
      expect((await cli('dewu', 'auth', 'login', '--phone', '123')).env.error.code).toBe('USAGE')
      expect(calls).toHaveLength(0)
    })

    it('裸游客（无设备材料）：前置校验 USAGE 指向 auth import，不发请求', async () => {
      const calls = login(jwtOf())
      const r = await cli('dewu', 'auth', 'login', '--phone', PHONE)
      expect(r.code).toBe(2)
      expect(r.env.error).toMatchObject({ code: 'USAGE' })
      expect(r.env.error.hint).toContain('auth import')
      expect(calls).toHaveLength(0)
    })

    it('auth mint：铸造产物 → 凭证（mintedToSession 纯映射 + 脚本缺失 USAGE）', async () => {
      // mintedToSession:spoofed_uuid 优先,sz_sk/jwt 透传,Bearer 去前缀
      expect(mintedToSession({ spoofed_uuid: '1122334455667788', sk: 'S'.repeat(92), jwt: `Bearer ${syntheticJwt({ userId: 7, isGuest: true })}`, iaid: 'ffffffffffffffff' })).toMatchObject({
        uuid: '1122334455667788',
        model: 'M610BD',
        sk: 'S'.repeat(92),
        auth_token: syntheticJwt({ userId: 7, isGuest: true }),
        duloginToken: '',
      })
      // spoofed_uuid 缺失时回落 iaid
      expect(mintedToSession({ iaid: 'aaaaaaaaaaaaaaaa', sk: 'x', jwt: '' }).uuid).toBe('aaaaaaaaaaaaaaaa')
      // 脚本不存在 → USAGE 且 hint 指向 --script
      const r = await cli('dewu', 'auth', 'mint', '--script', '/nonexistent/mint.py')
      expect(r.code).toBe(2)
      expect(r.env.error).toMatchObject({ code: 'USAGE' })
      expect(r.env.error.hint).toContain('--script')
      // 不给脚本、也没有环境变量 → USAGE（不写死本机路径）
      const savedMint = process.env.CATBUS_DEWU_MINT
      delete process.env.CATBUS_DEWU_MINT
      try {
        const noScript = await cli('dewu', 'auth', 'mint')
        expect(noScript.code).toBe(2)
        expect(noScript.env.error).toMatchObject({ code: 'USAGE' })
        expect(noScript.env.error.hint).toContain('CATBUS_DEWU_MINT')
      } finally {
        if (savedMint !== undefined) process.env.CATBUS_DEWU_MINT = savedMint
      }
      // uuid 格式不对 → USAGE，不静默换随机值
      const badUuid = await cli('dewu', 'auth', 'mint', 'NOT-HEX', '--script', '/nonexistent/mint.py')
      expect(badUuid.code).toBe(2)
      expect(badUuid.env.error).toMatchObject({ code: 'USAGE' })
      expect(badUuid.env.error.message).toContain('uuid')
    })

    it('只支持 sms：--method cookie、--cookie 被拒，不发短信', async () => {
      await importFile()
      const calls = login(jwtOf())
      const a = await cli('dewu', 'auth', 'login', '--method', 'cookie', '--phone', PHONE)
      expect(a.code).toBe(2)
      const b = await cli('dewu', 'auth', 'login', '--cookie', 'a=b', '--phone', PHONE)
      expect(b.env.error.code).toBe('UNSUPPORTED')
      expect(calls).toHaveLength(0)
    })

    it('响应头带 Bearer 前缀：存裸 JWT，后续请求只有一个 Bearer', async () => {
      await importFile()
      const jwt = jwtOf()
      const calls = login(`Bearer ${jwt}`)
      expect((await interactiveLogin()).code).toBe(0)
      expect((await saved()).scopes.main!.tokens.auth_token).toBe(jwt)
      await cli('dewu', 'feed', 'list')
      expect(header(calls.at(-1)!, 'X-Auth-Token')).toBe(`Bearer ${jwt}`)
    })

    it('导入后登录、再重登：设备材料整份保留，JWT 没有 uuid 也不丢', async () => {
      await importFile()
      const device = (await saved()).device
      const calls = login(jwtOf())
      for (let i = 0; i < 2; i++) {
        expect((await interactiveLogin()).code).toBe(0)
        expect((await saved()).device).toEqual(device)
      }
      // sendCaptcha（calls[0]）照上游不带 dhw；unionLogin（POST JSON，calls[1]）才带
      expect(new URL(calls[0]!.url).pathname).toBe(SEND)
      expect(header(calls[0]!, 'dhw')).toBeFalsy()
      expect(header(calls[1]!, 'dhw')).toBeTruthy()
      expect((await saved()).method).toBe('sms')
    })

    it('发码（登录期接口）头里不带 duloginToken 真值：2026-12-06 线上二分，带真值 401 签名认证失败', async () => {
      // 账号已有登录态（duloginToken 非空）时再发起短信登录：发码请求仍要按未登录形态发
      await importFile({ auth_token: syntheticJwt({ userId: 42, userName: '测试用户', isGuest: false, exp: Math.floor(NOW / 1000) + 365 * 86400 }), duloginToken: 'du-existing' })
      const calls = login(jwtOf())
      await interactiveLogin()
      const du = header(calls[0]!, 'duloginToken')
      // 不带该头或为空串都行（实现覆写为空串）；关键是不能是账号的真值
      expect(du === undefined || du === '').toBe(true)
      expect(header(calls[0]!, 'cookieToken')).toBe('du-existing')
      expect(header(calls[0]!, 'SK')).toBeTruthy()
    })

    it('JWT 的 uuid 与签名材料不同：保留材料的 uuid 并警告', async () => {
      await importFile()
      login(jwtOf({ uuid: '0000000000000001' }))
      const r = await interactiveLogin()
      expect(r.stderr).toContain('保留签名材料的 uuid')
      expect((await saved()).device.uuid).toBe(UUID)
    })

    it('登录失败：已有账号的凭证不变', async () => {
      await importFile()
      const before = await saved()
      login(jwtOf({ isGuest: true }))
      expect((await interactiveLogin()).env.error.code).toBe('UPSTREAM')
      expect(await saved()).toEqual(before)
    })

    it('两步之间换了设备材料：USAGE，不提交验证码', async () => {
      await importFile()
      const calls = login(jwtOf())
      await cli('dewu', 'auth', 'login', '--phone', PHONE)
      await importFile({ uuid: '00000000000000ff' })
      const r = await cli('dewu', 'auth', 'login', '--code', '123456')
      expect(r.env.error.code).toBe('USAGE')
      expect(paths(calls)).toEqual([SEND])
    })

    for (const [name, token] of [
      ['没有', ''],
      ['游客', syntheticJwt({ isGuest: true, userId: 1, exp: 1827466990 })],
      ['已过期', syntheticJwt({ userId: 1, exp: 1700000000 })],
    ] as const) {
      it(`登录后导入同一设备、文件的 JWT ${name}：材料更新，登录保留`, async () => {
        await importFile()
        const jwt = jwtOf({ uuid: UUID })
        login(jwt)
        await interactiveLogin()
        const r = await importFile({ auth_token: token })
        expect(r.env.data).toMatchObject({ method: 'sms', user: { id: '42', name: '测试用户' } })
        const c = await saved()
        expect(c.scopes.main!.tokens).toMatchObject({ auth_token: jwt, duloginToken: 'du-token' })
        expect(c.device.a16).toBe('0123456789abcdef')
      })
    }

    it('导入同一设备：文件没给的材料保留，有效的登录 JWT（带 Bearer 也行）替换', async () => {
      await importFile()
      const before = (await saved()).device
      const jwt = jwtOf({ userId: 7 })
      await importFile({ auth_token: `Bearer ${jwt}`, sk: '', a16: '', ks_hex: '', blk128_hex: '', tbl16_hex: '', p1: 0, p2: 0, ins_after: undefined })
      const c = await saved()
      expect(c.device).toEqual(before)
      expect(c.method).toBe('import')
      expect(c.scopes.main!.tokens.auth_token).toBe(jwt)
    })

    it('导入另一设备的材料会丢登录时：USAGE，不覆盖；-a 另存可以', async () => {
      // 签名材料前置：先导入设备 B（uuid 0000…01）的材料，在其上登录
      await importFile({ uuid: '0000000000000001' })
      login(jwtOf({ uuid: '0000000000000001' }))
      await interactiveLogin()
      const before = await saved()
      expect((await importFile()).env.error.code).toBe('USAGE')
      expect(await saved()).toEqual(before)
      expect((await importFile({}, '-a', 'device')).code).toBe(0)
      expect((await saved('device')).device.uuid).toBe(UUID)
    })
  })

  describe('auth import / status / logout', () => {
    let file: string
    beforeEach(() => {
      file = join(mkdtempSync(join(tmpdir(), 'dewu-test-')), 'session-live.json')
      writeFileSync(file, sessionJson())
    })
    afterEach(() => {
      rmSync(file, { force: true })
    })

    it('导入：凭证落盘（材料进 device，JWT 进 tokens），返回 Account', async () => {
      const r = await cli('dewu', 'auth', 'import', file)
      expect(r.code).toBe(0)
      expect(r.env.data).toMatchObject({
        platform: 'dewu', endpoint: 'app', account: 'default', method: 'import',
        user: { id: '2986078697', name: null },
      })
      const saved = await readCredential('dewu', 'app', 'default')
      expect(saved?.device.uuid).toBe(UUID)
      expect(saved?.device.model).toBe(MODEL)
      expect(saved?.device.ks_hex).toBe('aa'.repeat(131))
      expect(saved?.scopes.main?.tokens.auth_token).toBe(syntheticJwt({ iss: UUID, sub: UUID, exp: 1827466990, isGuest: true, userId: 2986078697 }))
      // current 指向导入的账号
      const list = await cli('dewu', 'auth', 'list')
      expect(list.env.data).toHaveLength(1)
      expect(list.env.data[0].current).toBe(true)
    })

    it('风控头红线：sks/skc/skt/adi/stoken 丢弃并警告，不进凭证', async () => {
      const dirty = join(mkdtempSync(join(tmpdir(), 'dewu-test-')), 'session-live.json')
      writeFileSync(dirty, sessionJson({ sks: 'x', skc: 'y', adi: 'z', stoken: 't', ltoken_header: 'lt' }))
      const r = await cli('dewu', 'auth', 'import', dirty)
      expect(r.code).toBe(0)
      expect(r.stderr).toContain('风控头')
      const saved = await readCredential('dewu', 'app', 'default')
      expect(saved?.device).not.toHaveProperty('sks')
      expect(saved?.device).not.toHaveProperty('ltoken_header')
    })

    it('auth status：解析 JWT 有效期；过期 → logged_in false', async () => {
      await cli('dewu', 'auth', 'import', file)
      const ok = await cli('dewu', 'auth', 'status')
      expect(ok.env.data).toMatchObject({
        logged_in: true,
        method: 'import',
        user: { id: '2986078697' },
        expires_at: '2027-11-29T13:43:10+08:00',
      })
      // 过期的 JWT
      const expired = join(mkdtempSync(join(tmpdir(), 'dewu-test-')), 'session-live.json')
      writeFileSync(expired, sessionJson({ auth_token: syntheticJwt({ exp: 1700000000, userId: 1 }) }))
      restoreSender?.()
      await cli('dewu', 'auth', 'import', '-a', 'old', expired)
      const off = await cli('dewu', 'auth', 'status', '-a', 'old')
      expect(off.env.data.logged_in).toBe(false)
      expect(off.env.data.user).toBeNull()
    })

    it('游客（未导入）auth status：logged_in false，不联网', async () => {
      restoreSender = mockSender(() => {
        throw new Error('auth status 不应联网')
      }) as () => void
      const r = await cli('dewu', 'auth', 'status')
      expect(r.env.data).toEqual({ logged_in: false, user: null, method: null, expires_at: null })
    })

    it('auth logout：删除凭证并清 _current', async () => {
      await cli('dewu', 'auth', 'import', file)
      const out = await cli('dewu', 'auth', 'logout')
      expect(out.code).toBe(0)
      expect(await readCredential('dewu', 'app', 'default').catch(() => null)).toBeNull()
    })
  })

  describe('auth rotate：轮换设备（本机设备池轮换，纯 Node 不依赖模拟器）', () => {
    const NEW_UUID = 'fedcba0987654321'
    const THIRD_UUID = '0123456789abcdef'
    /** 池文件里放两套材料（A=当前账号已在用，B/C 可轮换）。 */
    const poolJson = () =>
      JSON.stringify({
        devices: [
          { saved_at: '2026-12-01T00:00:00Z', device: { uuid: UUID, sk: 'A'.repeat(92), model: MODEL, a16: '0123456789abcdef' } },
          { saved_at: '2026-12-02T00:00:00Z', device: { uuid: NEW_UUID, sk: 'B'.repeat(92), model: 'M610BD', a16: 'fedcba0987654321', ks_hex: 'dd'.repeat(131), blk128_hex: 'ee'.repeat(128), tbl16_hex: 'ff'.repeat(16), shumeiid: 'pool-b' } },
          { saved_at: '2026-12-03T00:00:00Z', device: { uuid: THIRD_UUID, sk: 'C'.repeat(92), model: 'M610BD', a16: 'ffffffffffffffff' } },
        ],
      })
    const seedPool = () => {
      writeFileSync(join(process.env.CATBUS_HOME!, 'cache/dewu/app-device-pool.json'), poolJson())
    }

    it('成功路径：轮换到池里最新且 uuid 不同的材料，登录态/send_uuid 清空', async () => {
      // 先 import 建账号（uuid=UUID，带登录态 + send_uuid）
      const dir = mkdtempSync(join(tmpdir(), 'dewu-test-'))
      writeFileSync(
        join(dir, 's.json'),
        sessionJson({
          auth_token: syntheticJwt({ iss: UUID, sub: UUID, exp: Math.floor(NOW / 1000) + 30 * 86400, isGuest: false, userId: 42 }),
          duloginToken: 'du-old-login',
        }),
      )
      await cli('dewu', 'auth', 'import', join(dir, 's.json'))
      const before = (await readCredential('dewu', 'app', 'default'))!
      before.device.send_uuid = '8b1539d32e6dc6d7'
      await writeCredential(before)
      seedPool()

      const r = await cli('dewu', 'auth', 'rotate')
      expect(r.code).toBe(0)
      expect(r.env.data).toMatchObject({ account: 'default', method: 'import' })
      const saved = (await readCredential('dewu', 'app', 'default'))!
      // 最新且 ≠ 当前：THIRD_UUID（池里 saved_at 最新）
      expect(saved.device.uuid).toBe(THIRD_UUID)
      expect(saved.device.sk).toBe('C'.repeat(92))
      // 登录态清空；send_uuid 清掉（所选材料注册态自洽）
      expect(saved.scopes.main!.tokens.duloginToken ?? '').toBe('')
      expect(saved.scopes.main!.tokens.auth_token ?? '').toBe('')
      expect(saved.device.send_uuid).toBeUndefined()
      // 轮换后的材料入池（池里仍在，且排最新）
      const pool = JSON.parse(readFileSync(join(process.env.CATBUS_HOME!, 'cache/dewu/app-device-pool.json'), 'utf8'))
      expect(pool.devices.map((e: { device: { uuid: string } }) => e.device.uuid)).toContain(THIRD_UUID)
    })

    it('池里只剩当前 uuid：USAGE，提示先 import/mint 入池；池空同样 USAGE', async () => {
      await cli('dewu', 'auth', 'import', (() => {
        const dir = mkdtempSync(join(tmpdir(), 'dewu-test-'))
        const f = join(dir, 's.json')
        writeFileSync(f, sessionJson())
        return f
      })())
      // 池里只有当前 uuid 一套
      writeFileSync(
        join(process.env.CATBUS_HOME!, 'cache/dewu/app-device-pool.json'),
        JSON.stringify({ devices: [{ saved_at: '2026-12-01T00:00:00Z', device: { uuid: UUID, sk: 'A'.repeat(92) } }] }),
      )
      const r = await cli('dewu', 'auth', 'rotate')
      expect(r.code).toBe(2)
      expect(r.env.error).toMatchObject({ code: 'USAGE' })
      expect(r.env.error.hint).toContain('auth import')
      // 池空
      writeFileSync(join(process.env.CATBUS_HOME!, 'cache/dewu/app-device-pool.json'), JSON.stringify({ devices: [] }))
      const r2 = await cli('dewu', 'auth', 'rotate')
      expect(r2.code).toBe(2)
      expect(r2.env.error).toMatchObject({ code: 'USAGE' })
    })

    it('旧单份 app-device.json 自动迁入池（兼容）', async () => {
      mkdirSync(join(process.env.CATBUS_HOME!, 'cache/dewu'), { recursive: true })
      writeFileSync(
        join(process.env.CATBUS_HOME!, 'cache/dewu/app-device.json'),
        JSON.stringify({ saved_at: '2026-12-01T00:00:00Z', device: { uuid: NEW_UUID, sk: 'B'.repeat(92) } }),
      )
      // 无凭证（pool 里 NEW_UUID ≠ 无当前设备），直接 rotate 应选到 NEW_UUID
      const r = await cli('dewu', 'auth', 'rotate')
      expect(r.code).toBe(0)
      const saved = (await readCredential('dewu', 'app', 'default'))!
      expect(saved.device.uuid).toBe(NEW_UUID)
      expect(saved.device.sk).toBe('B'.repeat(92))
    })
  })

  describe('设备池健康与寿命（403 冷却、自愈、expired、auth pool、mint --count）', () => {
    const poolPath = () => join(process.env.CATBUS_HOME!, 'cache/dewu/app-device-pool.json')
    const readPoolFile = () => JSON.parse(readFileSync(poolPath(), 'utf8')) as { devices: { saved_at: string; device: Record<string, unknown>; health?: string; cooldown_until?: number }[] }
    const seedPool = (devices: { uuid: string; sk?: string; health?: string; cooldown_until?: number }[]) => {
      mkdirSync(join(process.env.CATBUS_HOME!, 'cache/dewu'), { recursive: true })
      writeFileSync(
        poolPath(),
        JSON.stringify({
          devices: devices.map((d) => ({
            saved_at: '2026-12-01T00:00:00Z',
            device: { uuid: d.uuid, sk: d.sk ?? 'S'.repeat(92), model: MODEL },
            ...(d.health ? { health: d.health } : {}),
            ...(d.cooldown_until != null ? { cooldown_until: d.cooldown_until } : {}),
          })),
        }),
      )
    }

    it('403「设备环境异常」：当前设备的池条目标记 cooldown，报 RISK_CONTROL blocked', async () => {
      const importDir = mkdtempSync(join(tmpdir(), 'dewu-test-'))
      writeFileSync(join(importDir, 's.json'), sessionJson())
      await cli('dewu', 'auth', 'import', join(importDir, 's.json'))
      restoreSender?.()
      restoreSender = mockSender(() => fakeResponse(JSON.stringify({ code: 403, msg: '设备环境异常' }), { status: 403, headers: [['content-type', 'application/json']] }))
      const r = await cli('dewu', 'feed', 'list')
      expect(r.code).toBe(5)
      expect(r.env.error).toMatchObject({ code: 'RISK_CONTROL', detail: { kind: 'blocked', code: 403, uuid: UUID } })
      // 池条目被标记：health cooldown、冷却到 NOW + 3h
      const pool = readPoolFile()
      const entry = pool.devices.find((e) => e.device.uuid === UUID)
      expect(entry?.health).toBe('cooldown')
      expect(entry?.cooldown_until).toBe(NOW + 3 * 60 * 60 * 1000)
      // 当前账号凭证里的 device 也带上了健康标记
      const cred = (await readCredential('dewu', 'app', 'default'))!
      expect(cred.device.health).toBe('cooldown')
      expect(cred.device.cooldown_until).toBe(NOW + 3 * 60 * 60 * 1000)
    })

    it('403 消息不是「设备环境异常」时不标记（按 msg 精确匹配）', async () => {
      seedPool([{ uuid: UUID }])
      restoreSender = mockSender(() => fakeResponse(JSON.stringify({ code: 403, msg: '其他错误' }), { status: 403, headers: [['content-type', 'application/json']] }))
      const r = await cli('dewu', 'feed', 'list')
      expect(r.code).toBe(7)
      expect(r.env.error.code).toBe('UPSTREAM')
      expect(readPoolFile().devices[0]!.health).toBeUndefined()
    })

    it('403 返回 HTML 页面（非 JSON）且带「设备环境异常」时同样标记', async () => {
      const importDir = mkdtempSync(join(tmpdir(), 'dewu-test-'))
      writeFileSync(join(importDir, 's.json'), sessionJson())
      await cli('dewu', 'auth', 'import', join(importDir, 's.json'))
      restoreSender?.()
      restoreSender = mockSender(() => fakeResponse('<html><body>403 Forbidden：设备环境异常</body></html>', { status: 403, headers: [['content-type', 'text/html']] }))
      const r = await cli('dewu', 'feed', 'list')
      expect(r.env.error).toMatchObject({ code: 'RISK_CONTROL', detail: { kind: 'blocked' } })
      expect(readPoolFile().devices.find((e) => e.device.uuid === UUID)?.health).toBe('cooldown')
    })

    it('auth pool：列出 uuid 前几位、健康、冷却剩余、入池时间；过期冷却读时惰性回 ok 并落盘', async () => {
      // B 还在冷却（剩 1000ms），C 冷却已过点，D 材料缺 sk（expired）
      seedPool([
        { uuid: UUID },
        { uuid: 'fedcba0987654321', health: 'cooldown', cooldown_until: NOW + 1000 },
        { uuid: '0123456789abcdef', health: 'cooldown', cooldown_until: NOW - 1 },
        { uuid: 'aaaa0000bbbb1111', sk: '' },
      ])
      let r = await cli('dewu', 'auth', 'pool')
      expect(r.code).toBe(0)
      expect(r.env.data).toEqual([
        { uuid: `${UUID.slice(0, 8)}…`, health: 'ok', cooldown_remaining: 0, saved_at: '2026-12-01T00:00:00Z', current: false },
        { uuid: 'fedcba09…', health: 'cooldown', cooldown_remaining: 1000, saved_at: '2026-12-01T00:00:00Z', current: false },
        { uuid: '01234567…', health: 'ok', cooldown_remaining: 0, saved_at: '2026-12-01T00:00:00Z', current: false },
        { uuid: 'aaaa0000…', health: 'expired', cooldown_remaining: 0, saved_at: '2026-12-01T00:00:00Z', current: false },
      ])
      // 过点的 cooldown 已落盘回 ok
      expect(readPoolFile().devices[2]!.health).toBe('ok')
      expect(readPoolFile().devices[2]!.cooldown_until).toBeUndefined()
      // 时钟推过冷却点：B 也自愈
      restoreClock()
      restoreClock = rand.deterministic({ now: NOW + 3 * 60 * 60 * 1000 + 1 })
      r = await cli('dewu', 'auth', 'pool')
      expect(r.env.data[1]).toMatchObject({ health: 'ok', cooldown_remaining: 0 })
      expect(readPoolFile().devices[1]!.health).toBe('ok')
    })

    it('rotate 跳过 cooldown 中的设备，挑健康的', async () => {
      const importDir = mkdtempSync(join(tmpdir(), 'dewu-test-'))
      writeFileSync(join(importDir, 's.json'), sessionJson())
      await cli('dewu', 'auth', 'import', join(importDir, 's.json'))
      seedPool([
        { uuid: 'fedcba0987654321', health: 'cooldown', cooldown_until: NOW + 2 * 60 * 60 * 1000 },
        { uuid: '0123456789abcdef' },
      ])
      const r = await cli('dewu', 'auth', 'rotate')
      expect(r.code).toBe(0)
      const saved = (await readCredential('dewu', 'app', 'default'))!
      expect(saved.device.uuid).toBe('0123456789abcdef')
    })

    it('rotate 择优：多套健康时取最新，冷却中的即使更新也跳过', async () => {
      const importDir = mkdtempSync(join(tmpdir(), 'dewu-test-'))
      writeFileSync(join(importDir, 's.json'), sessionJson())
      await cli('dewu', 'auth', 'import', join(importDir, 's.json'))
      seedPool([
        { uuid: 'aaaaaaaaaaaaaaaa' },
        { uuid: 'bbbbbbbbbbbbbbbb' },
        { uuid: 'cccccccccccccccc', health: 'cooldown', cooldown_until: NOW + 60 * 60 * 1000 },
      ])
      const r = await cli('dewu', 'auth', 'rotate')
      expect(r.code).toBe(0)
      expect((await readCredential('dewu', 'app', 'default'))!.device.uuid).toBe('bbbbbbbbbbbbbbbb')
    })

    it('rotate 到冷却中的设备时不会选它；冷却结束后再 rotate 才能选', async () => {
      const importDir = mkdtempSync(join(tmpdir(), 'dewu-test-'))
      writeFileSync(join(importDir, 's.json'), sessionJson())
      await cli('dewu', 'auth', 'import', join(importDir, 's.json'))
      seedPool([{ uuid: 'fedcba0987654321', health: 'cooldown', cooldown_until: NOW + 1000 }])
      expect((await cli('dewu', 'auth', 'rotate')).code).toBe(2)
      restoreClock()
      restoreClock = rand.deterministic({ now: NOW + 2000 })
      const r = await cli('dewu', 'auth', 'rotate')
      expect(r.code).toBe(0)
      expect((await readCredential('dewu', 'app', 'default'))!.device.uuid).toBe('fedcba0987654321')
      // 自愈落盘
      expect(readPoolFile().devices.find((e) => e.device.uuid === 'fedcba0987654321')?.health).toBe('ok')
    })

    it('rotate：可用的全部在冷却 → USAGE 带最早冷却剩余时间', async () => {
      const importDir = mkdtempSync(join(tmpdir(), 'dewu-test-'))
      writeFileSync(join(importDir, 's.json'), sessionJson())
      await cli('dewu', 'auth', 'import', join(importDir, 's.json'))
      seedPool([{ uuid: 'fedcba0987654321', health: 'cooldown', cooldown_until: NOW + 2 * 60 * 60 * 1000 + 5 * 60 * 1000 }])
      const r = await cli('dewu', 'auth', 'rotate')
      expect(r.code).toBe(2)
      expect(r.env.error.code).toBe('USAGE')
      expect(r.env.error.message).toContain('冷却')
      expect(r.env.error.message).toContain('2小时5分')
      expect(r.env.error.hint).toContain('auth pool')
    })

    it('rotate：其他设备都是 expired（缺 sz_sk）→ USAGE 提示入池', async () => {
      const importDir = mkdtempSync(join(tmpdir(), 'dewu-test-'))
      writeFileSync(join(importDir, 's.json'), sessionJson())
      await cli('dewu', 'auth', 'import', join(importDir, 's.json'))
      seedPool([{ uuid: 'fedcba0987654321', sk: '' }])
      const r = await cli('dewu', 'auth', 'rotate')
      expect(r.code).toBe(2)
      expect(r.env.error).toMatchObject({ code: 'USAGE' })
      expect(r.env.error.hint).toContain('auth import')
    })

    describe('mint --count 批量入池（假铸造工厂，离线）', () => {
      const shimDir = () => mkdtempSync(join(tmpdir(), 'dewu-shim-'))
      /** 替换铸造子进程：按 [脚本, uuid, 前缀] 写产物文件，打印 [saved] 路径。 */
      const fakeMinter = (dir: string) => {
        const calls: string[][] = []
        vi.spyOn(sys, 'python3').mockImplementation(async (args) => {
          calls.push(args)
          const uuid = args[1]!
          const out = join(dir, `product-${uuid}.json`)
          writeFileSync(out, JSON.stringify({ identity: { spoofed_uuid: uuid, sk: 'M'.repeat(92), jwt: `fake.${uuid}.jwt` } }))
          return `[saved] ${out}\n`
        })
        return calls
      }

      it('--count 3：三套全部入池、每次间隔 1.2 秒，不落当前账号', async () => {
        const dir = shimDir()
        const script = join(dir, 'mint.py')
        writeFileSync(script, '# fake\n')
        const calls = fakeMinter(dir)
        const sleep = vi.spyOn(rand, 'sleep')
        const r = await cli('dewu', 'auth', 'mint', '--count', '3', '--script', script)
        expect(r.code).toBe(0)
        expect(r.env.data).toMatchObject({ minted: 3 })
        expect(calls).toHaveLength(3)
        // 两次套间等待，每次 1.2 秒
        expect(sleep.mock.calls.filter(([ms]) => ms === 1200)).toHaveLength(2)
        const pool = readPoolFile()
        expect(pool.devices).toHaveLength(3)
        // 三套 uuid 各不相同，与输出一致；每套都有 sz_sk
        const uuids = pool.devices.map((e) => String(e.device.uuid))
        expect(new Set(uuids).size).toBe(3)
        expect(r.env.data.uuids).toEqual(uuids)
        for (const e of pool.devices) expect(String(e.device.sk)).toHaveLength(92)
        // 批量只入池、不动当前账号：没有产生 default 凭证
        expect(await readCredential('dewu', 'app', 'default').catch(() => null)).toBeNull()
      })

      it('--count 1：只入池、不落账号，输出批量汇总（与不给 --count 区分）', async () => {
        const dir = shimDir()
        const script = join(dir, 'mint.py')
        writeFileSync(script, '# fake\n')
        const calls = fakeMinter(dir)
        const r = await cli('dewu', 'auth', 'mint', '--count', '1', '--script', script)
        expect(r.code).toBe(0)
        expect(r.env.data).toMatchObject({ minted: 1 })
        expect(calls).toHaveLength(1)
        const devices = readPoolFile().devices
        expect(devices).toHaveLength(1)
        // 池是设备材料库：游客 JWT / duloginToken 不落池
        expect(devices[0]!.device).not.toHaveProperty('auth_token')
        expect(devices[0]!.device).not.toHaveProperty('duloginToken')
        expect(await readCredential('dewu', 'app', 'default').catch(() => null)).toBeNull()
      })

      it('不给 --count：行为不变，铸造产物落当前账号', async () => {
        const dir = shimDir()
        const script = join(dir, 'mint.py')
        writeFileSync(script, '# fake\n')
        fakeMinter(dir)
        const r = await cli('dewu', 'auth', 'mint', '--script', script)
        expect(r.code).toBe(0)
        expect(r.env.data).toMatchObject({ platform: 'dewu', account: 'default', method: 'import' })
        expect((await readCredential('dewu', 'app', 'default'))!.device.sk).toBe('M'.repeat(92))
      })

      it('批量中途失败：已成功的套件留在池里，错误带进度', async () => {
        const dir = shimDir()
        const script = join(dir, 'mint.py')
        writeFileSync(script, '# fake\n')
        let n = 0
        vi.spyOn(sys, 'python3').mockImplementation(async (args) => {
          if (++n > 2) throw new Error('模拟器挂了')
          const uuid = args[1]!
          const out = join(dir, `product-${uuid}.json`)
          writeFileSync(out, JSON.stringify({ identity: { spoofed_uuid: uuid, sk: 'M'.repeat(92), jwt: `fake.${uuid}.jwt` } }))
          return `[saved] ${out}\n`
        })
        const r = await cli('dewu', 'auth', 'mint', '--count', '3', '--script', script)
        expect(r.code).toBe(7)
        expect(r.env.error.message).toContain('已入池 2/3 套')
        expect(readPoolFile().devices).toHaveLength(2)
      })

      it('非法取值：--count 0 / 21、uuid 与 --count 一起用都是 USAGE', async () => {
        const dir = shimDir()
        const script = join(dir, 'mint.py')
        writeFileSync(script, '# fake\n')
        fakeMinter(dir)
        const zero = await cli('dewu', 'auth', 'mint', '--count', '0', '--script', script)
        expect(zero.env.error).toMatchObject({ code: 'USAGE' })
        const big = await cli('dewu', 'auth', 'mint', '--count', '21', '--script', script)
        expect(big.env.error).toMatchObject({ code: 'USAGE' })
        const both = await cli('dewu', 'auth', 'mint', '0123456789abcdef', '--count', '2', '--script', script)
        expect(both.env.error).toMatchObject({ code: 'USAGE' })
      })
    })

    it('auth login 回填跳过 expired：取池里最新一套材料完整的', async () => {
      // 先登出一份完整材料，再在池尾塞一套缺 sz_sk 的（最新但 expired）
      const importDir = mkdtempSync(join(tmpdir(), 'dewu-test-'))
      writeFileSync(join(importDir, 's.json'), sessionJson())
      await cli('dewu', 'auth', 'import', join(importDir, 's.json'))
      const pool = readPoolFile()
      pool.devices.push({ saved_at: '2026-12-02T00:00:00Z', device: { uuid: 'ffffffffffffffff', sk: '' } })
      writeFileSync(poolPath(), JSON.stringify(pool))
      await cli('dewu', 'auth', 'logout')
      const calls: PreparedRequest[] = []
      restoreSender?.()
      restoreSender = mockSender((p) => {
        calls.push(p)
        return fakeResponse('{"code":200,"msg":"ok"}', { headers: [['content-type', 'application/json']] })
      })
      const r = await cli('dewu', 'auth', 'login', '--phone', '13800000000')
      expect(r.code).toBe(0)
      // 回填发生在发码前：发码签名用 UUID（完整材料）而不是池尾 expired 的 ffff…
      const sent = calls.find((c) => new URL(c.url).pathname.endsWith('/sendCaptcha'))!
      expect(sent).toBeTruthy()
      const fields = Object.fromEntries(new URLSearchParams(String(sent.body)))
      const { sign: sig, msgType: _msgType, ...signed } = fields
      expect(sign.formSign(signed, undefined, UUID)).toBe(sig)
      expect(sign.formSign(signed, undefined, 'ffffffffffffffff')).not.toBe(sig)
    })

    it('auth pool：空池输出空数组，不联网', async () => {
      restoreSender = mockSender(() => {
        throw new Error('auth pool 不应联网')
      })
      const r = await cli('dewu', 'auth', 'pool')
      expect(r.code).toBe(0)
      expect(r.env.data).toEqual([])
      expect(r.env).toMatchObject({ ok: true, resource: 'auth', action: 'pool' })
    })

    it('auth pool：current 标当前账号在用的设备；--fields 只输出指定字段', async () => {
      const importDir = mkdtempSync(join(tmpdir(), 'dewu-test-'))
      writeFileSync(join(importDir, 's.json'), sessionJson())
      await cli('dewu', 'auth', 'import', join(importDir, 's.json'))
      seedPool([
        { uuid: 'fedcba0987654321' },
        { uuid: UUID },
      ])
      const r = await cli('dewu', 'auth', 'pool')
      expect(r.env.data.map((x: any) => [x.uuid, x.current])).toEqual([
        ['fedcba09…', false],
        [`${UUID.slice(0, 8)}…`, true],
      ])
      const f = await cli('dewu', 'auth', 'pool', '--fields', 'uuid,health,current')
      expect(f.env.data).toEqual([
        { uuid: 'fedcba09…', health: 'ok', current: false },
        { uuid: `${UUID.slice(0, 8)}…`, health: 'ok', current: true },
      ])
    })

    it('auth pool：缺 uuid 的坏条目也列出（health=expired），不崩溃', async () => {
      seedPool([{ uuid: '', sk: 'S'.repeat(92) }])
      const r = await cli('dewu', 'auth', 'pool')
      expect(r.code).toBe(0)
      expect(r.env.data).toEqual([
        { uuid: '(uuid 缺失)', health: 'expired', cooldown_remaining: 0, saved_at: '2026-12-01T00:00:00Z', current: false },
      ])
    })
  })

  // ---- 商品搜索 / 详情（风控接口，桥代发）——2026-12-04 扩展（AGENTS 4.7） ----

  /** 桥路径走全局 fetch；mockSender 只兜底：出现平台直连（应该走桥 / 纯 Node mock）即失败。 */
  const guardSender = () => {
    restoreSender = mockSender(() => {
      throw new Error('不应直连平台的请求（该命令应走桥）')
    })
  }

  it('item get：纯 Node POST detailV5，归一化 Item（kind goods，分→元）', async () => {
    const calls = mock({
      '/api/v1/app/index/ice/flow/product/detailV5': (p) => {
        expect(p.method).toBe('POST')
        // body 预填 loginToken（App ad.g 语义），业务字段 spuId 保留
        const body = JSON.parse(String(p.body))
        expect(body.spuId).toBe(105000001)
        expect(body).toHaveProperty('loginToken')
        expect(body.newSign).toMatch(/^[0-9a-f]{32}$/)
        return json(fixture('detail_v5.json'))
      },
    })
    const r = await cli('dewu', 'item', 'get', '105000001')
    expect(r.code).toBe(0)
    expect(r.env).toMatchObject({ ok: true, platform: 'dewu', resource: 'item', action: 'get' })
    expect(r.env.data).toMatchObject({
      id: '105000001',
      kind: 'goods',
      url: 'https://www.dewu.com/router/goods/Index?productId=105000001',
      title: '测试品牌 A 实战篮球鞋 男女同款',
      price: { amount: 199, currency: 'CNY' },
      cover: 'https://img.dewu.com/dewu/test/detail-1.jpg',
      created_at: '2026-10-26T15:33:20+08:00',
    })
    expect(r.env.data.media).toHaveLength(2)
    expect(calls).toHaveLength(1)
  })

  it('item get：商品页链接可解析出 productId；非法参数 USAGE', async () => {
    const calls = mock({
      '/api/v1/app/index/ice/flow/product/detailV5': () => json(fixture('detail_v5.json')),
    })
    const r = await cli('dewu', 'item', 'get', 'https://www.dewu.com/router/goods/Index?productId=105000001')
    expect(r.code).toBe(0)
    expect(JSON.parse(String(calls[0]!.body)).spuId).toBe(105000001)
    const bad = await cli('dewu', 'item', 'get', '不是链接')
    expect(bad.code).toBe(2)
    expect(bad.env.error).toMatchObject({ code: 'USAGE' })
    expect(calls).toHaveLength(1)
  })

  it('item search：纯 Node POST entry/search/list，默认排序 body，游标 {page,lastId}', async () => {
    let page = 0
    const calls = mock({
      '/api/v1/app/search/entry/search/list': (p) => {
        const body = JSON.parse(String(p.body))
        page = body.page
        if (page === 0) return json(fixture('search_list.json'))
        if (page === 1) return json(fixture('search_list_p2.json'))
        // 第 2 页之后没有更多
        return json('{"code":200,"msg":"ok","data":{"requestId":"r","page":3,"lastId":null,"total":6630,"productList":[]}}')
      },
    })
    const r = await cli('dewu', 'item', 'search', '篮球鞋')
    expect(r.code).toBe(0)
    // 归一化：dataType 0 的商品条目，装饰卡跳过；价格分 → 元
    expect(r.env.data).toHaveLength(2)
    expect(r.env.data[0]).toMatchObject({
      id: '105000001',
      kind: 'goods',
      title: '测试品牌 A 实战篮球鞋 男女同款',
      price: { amount: 199 },
      cover: 'https://img.dewu.com/dewu/test/search-1.jpg',
    })
    expect(r.env.page).toEqual({ cursor: '{"p":1,"l":"20"}', has_more: true })
    // 第一页请求体（App wire 形态，2026-12-04）
    const body = JSON.parse(String(calls[0]!.body))
    expect(calls[0]!.url).toBe('https://app.dewu.com/api/v1/app/search/entry/search/list')
    expect(body).toMatchObject({
      title: '篮球鞋',
      scene: 'trans_product',
      sortType: 0,
      sortMode: 1,
      showHot: 1,
      limit: 20,
      page: 0,
      lastId: '',
      abTest: [],
      initFilter: {},
      loginToken: '',
    })
    // 翻页：--limit 3 会取满（第一页 2 条 + 第二页 1 条），cursor 停在第二页
    const r2 = await cli('dewu', 'item', 'search', '篮球鞋', '--limit', '3')
    expect(r2.env.data).toHaveLength(3)
    expect(r2.env.page).toEqual({ cursor: '{"p":2,"l":"40"}', has_more: true })
    const r3 = await cli('dewu', 'item', 'search', '篮球鞋', '--limit', '5', '--cursor', '{"p":1,"l":"20"}')
    expect(r3.code).toBe(0)
    expect(r3.env.data.map((x: any) => x.id)).toEqual(['105000003'])
    // 续翻从游标起步：某次请求 page=1 + lastId='20'；取完后（页 2 空）停住
    expect(calls.map((c) => JSON.parse(String(c.body)))).toEqual(
      expect.arrayContaining([expect.objectContaining({ page: 1, lastId: '20' })]),
    )
    expect(page).toBe(2)
  })

  it('item search：--sort price_asc / 筛选进 filterData；品牌名按面板解析', async () => {
    const bodies: any[] = []
    const calls = mock({
      '/api/v1/app/search/entry/search/screen': (p) => {
        bodies.push({ kind: 'screen', body: JSON.parse(String(p.body)) })
        return json(fixture('search_screen.json'))
      },
      '/api/v1/app/search/entry/search/list': (p) => {
        bodies.push({ kind: 'list', body: JSON.parse(String(p.body)) })
        return json(fixture('search_list.json'))
      },
    })
    const r = await cli('dewu', 'item', 'search', '篮球鞋', '--sort', 'price_asc', '--brand', '测试品牌A', '--size', '42', '--price-min', '100', '--price-max', '300', '--service', 'has_price')
    expect(r.code).toBe(0)
    expect(bodies[0]).toMatchObject({ kind: 'screen', body: { title: '篮球鞋', scene: 'trans_product', initFilter: {} } })
    expect(bodies[1]!.body).toMatchObject({
      sortType: 2,
      sortMode: 0,
      filterData: { brandId: '1020001', property: '42', price: '100,300', service: 'has_price' },
    })
  })

  it('item search：面板里没有的品牌名报 USAGE；brand 传 id 直接用', async () => {
    const calls = mock({
      '/api/v1/app/search/entry/search/screen': () => json(fixture('search_screen.json')),
      '/api/v1/app/search/entry/search/list': () => json(fixture('search_list.json')),
    })
    const miss = await cli('dewu', 'item', 'search', '篮球鞋', '--brand', '不存在的品牌')
    expect(miss.code).toBe(2)
    expect(miss.env.error).toMatchObject({ code: 'USAGE' })
    const afterMiss = calls.length
    const byId = await cli('dewu', 'item', 'search', '篮球鞋', '--brand', '1020001')
    expect(byId.code).toBe(0)
    const body = JSON.parse(String(calls.at(-1)!.body))
    expect(body.filterData).toEqual({ brandId: '1020001' })
    // 品牌名解析失败时没发 list 请求（先校验后执行）
    expect(calls.slice(0, afterMiss).map((c) => c.url)).not.toContain('https://app.dewu.com/api/v1/app/search/entry/search/list')
  })

  it('item search：--category 进 filterData.frontCategoryId；取值不合法 USAGE', async () => {
    const bodies: any[] = []
    const calls = mock({
      '/api/v1/app/search/entry/search/list': (p) => {
        bodies.push(JSON.parse(String(p.body)))
        return json(fixture('search_list.json'))
      },
    })
    const r = await cli('dewu', 'item', 'search', '篮球鞋', '--category', 'A01')
    expect(r.code).toBe(0)
    expect(bodies).toHaveLength(1)
    expect(bodies[0]!.filterData).toEqual({ frontCategoryId: 'A01' })
    const bad = await cli('dewu', 'item', 'search', '篮球鞋', '--category', '不 合法')
    expect(bad.code).toBe(2)
    expect(bad.env.error).toMatchObject({ code: 'USAGE' })
    // 非法取值先校验后执行：不发 list 请求
    expect(bodies).toHaveLength(1)
  })

  it('item categories：纯 Node POST screen，输出 Category[]（cpv 跳过、价格区间 id）', async () => {
    const calls = mock({
      '/api/v1/app/search/entry/search/screen': (p) => {
        expect(JSON.parse(String(p.body))).toMatchObject({ title: '篮球鞋', initFilter: {} })
        return json(fixture('search_screen.json'))
      },
    })
    const r = await cli('dewu', 'item', 'categories', '篮球鞋')
    expect(r.code).toBe(0)
    expect(r.env.data).toEqual([
      { id: '0,410', name: '低价之选', parent_id: 'price' },
      { id: '411,2990', name: '经济划算', parent_id: 'price' },
      { id: 'has_price', name: '仅看有货', parent_id: 'service' },
      { id: 'free_return_d7', name: '七天无理由', parent_id: 'service' },
      { id: '36', name: '36', parent_id: 'property' },
      { id: '42', name: '42', parent_id: 'property' },
      { id: '1020001', name: '测试品牌A', parent_id: 'brandId' },
      { id: '1020002', name: '测试品牌B', parent_id: 'brandId' },
      { id: 'A01', name: '鞋类', parent_id: 'frontCategoryId' },
    ])
    expect(calls).toHaveLength(1)
  })

  // ---- 社区帖子 / 评论 / 其他用户（纯 Node，无风控，不走桥） ----

  it('post get：纯 Node GET trend-detail，归一化 Item（video）', async () => {
    // 不碰桥：stub fetch 在桥地址上直接抛错
    restoreFetch = stubFetchRefuseAll()
    const calls = mock({
      '/sns-cnt-center/v1/content/trend-detail': (p) => {
        expect(p.url).toContain('contentId=490000001')
        expect(p.url).toContain('source=1')
        return json(fixture('trend_detail.json'))
      },
    })
    const r = await cli('dewu', 'post', 'get', '490000001')
    expect(r.code).toBe(0)
    expect(r.env.data).toMatchObject({
      id: '490000001',
      kind: 'video',
      url: 'https://www.dewu.com/trend/490000001',
      title: '测试标题：一双平价篮球鞋的日常体验',
      author: { id: '10000001', name: '测试作者甲', avatar: 'https://img.dewu.com/dewu/test/author-1.jpg' },
      created_at: '2026-06-04T18:32:41+08:00',
      cover: 'https://img.dewu.com/dewu/test/post-cover.jpg',
    })
    expect(r.env.data.stats).toEqual({ views: 7623, likes: 54, comments: 15, collects: 40, shares: 6 })
    expect(r.env.data.media).toHaveLength(1)
    expect(r.env.data.media[0]).toMatchObject({ type: 'video' })
    expect(calls).toHaveLength(1)
  })

  it('post get：帖子链接可解析 contentId；外部 URL USAGE', async () => {
    restoreFetch = stubFetchRefuseAll()
    mock({
      '/sns-cnt-center/v1/content/trend-detail': () => json(fixture('trend_detail.json')),
    })
    const byUrl = await cli('dewu', 'post', 'get', 'https://www.dewu.com/trend/490000001')
    expect(byUrl.code).toBe(0)
    expect(byUrl.env.data.id).toBe('490000001')
    const badUrl = await cli('dewu', 'post', 'get', 'https://other.example.com/x')
    expect(badUrl.code).toBe(2)
    expect(badUrl.env.error).toMatchObject({ code: 'USAGE' })
  })

  it('post search：纯 Node POST content-list，--type video → itemType 1，kind 按 contentFormat', async () => {
    restoreFetch = stubFetchRefuseAll()
    const calls = mock({
      '/sns-rec/v1/search/content-list': (p) => {
        expect(p.method).toBe('POST')
        const body = JSON.parse(String(p.body))
        expect(body).toMatchObject({ keyword: '球鞋', currentSize: '0', contentsNum: 0, source: 0, itemType: 1 })
        return json(fixture('content_list.json'))
      },
    })
    const r = await cli('dewu', 'post', 'search', '球鞋', '--type', 'video')
    expect(r.code).toBe(0)
    // feedType 45 的装饰卡跳过；contentFormat 1 → video、0 → image
    expect(r.env.data).toHaveLength(2)
    expect(r.env.data[0]).toMatchObject({
      id: '490000001',
      kind: 'video',
      url: 'https://www.dewu.com/trend/490000001',
      title: '测试标题：一双平价篮球鞋的日常体验',
    })
    expect(r.env.data[1].kind).toBe('image')
    expect(r.env.page).toBeNull()
    expect(calls).toHaveLength(1)
  })

  it('comment list：纯 Node GET content-reply-list，归一化 Comment[]，lastId 空 → 无下一页', async () => {
    restoreFetch = stubFetchRefuseAll()
    const calls = mock({
      '/sns-itr/v1/reply/content-reply-list': (p) => {
        const q = new URL(p.url).searchParams
        expect(q.get('contentId')).toBe('490000001')
        expect(q.get('contentType')).toBe('1')
        return json(fixture('reply_list.json'))
      },
    })
    const r = await cli('dewu', 'comment', 'list', '490000001')
    expect(r.code).toBe(0)
    expect(r.env.data).toHaveLength(2)
    expect(r.env.data[0]).toMatchObject({
      id: '450000001',
      item_id: '490000001',
      parent_id: null,
      author: { id: '10000002', name: '测试评论者乙' },
      text: '刚上脚硬不硬[鉴别_blue]',
    })
    expect(r.env.data[0]!.stats).toEqual({ likes: 3, replies: 2 })
    // 楼中楼预览保留在原始对象里（--raw 的 child.replyList）
    expect(r.env.data[1]!.media).toHaveLength(1)
    expect(r.env.data[1]!.media[0]).toMatchObject({ type: 'image' })
    // 服务端 lastId 为空：没有下一页
    expect(r.env.page).toEqual({ cursor: null, has_more: false })
    expect(calls).toHaveLength(1)
  })

  it('comment list：非帖子参数 USAGE', async () => {
    restoreFetch = stubFetchRefuseAll()
    mock({})
    const r = await cli('dewu', 'comment', 'list', 'https://other.example.com/x')
    expect(r.code).toBe(2)
    expect(r.env.error).toMatchObject({ code: 'USAGE' })
  })

  it('user get <id>：纯 Node profile-visit，归一化 User；me 走 user-index', async () => {
    await importedDefault()
    // 其他用户：纯 Node（fetch 拒桥、mockSender 走 profile-visit）
    restoreFetch = stubFetchRefuseAll()
    const calls = mock({
      '/sns-user-biz/v1/user/profile-visit': (p) => {
        expect(p.url).toContain('userId=10000001')
        return json(fixture('profile_visit.json'))
      },
    })
    const r = await cli('dewu', 'user', 'get', '10000001', '-a', 'default')
    expect(r.code).toBe(0)
    expect(r.env.data).toMatchObject({
      id: '10000001',
      name: '测试作者甲',
      bio: '买鞋要买自己喜欢的，保持一份初心！',
      avatar: 'https://img.dewu.com/dewu/test/author-1.jpg',
    })
    expect(r.env.data.stats).toEqual({ followers: 15091, following: 165, items: 0, likes: null })
    expect(calls).toHaveLength(1)
    // me 走纯 Node user-index
    const meCalls = mock({
      '/api/v1/app/biz-aggregate/me/user-index': () => json('{"code":200,"msg":"成功","data":{"modules":[{"key":"userHeader","data":{"userInfo":{"userId":2985655707,"userName":"得物er-TEST","icon":"https://img.dewu.com/dewu/test/me.jpg"}}}]}}'),
    })
    const me = await cli('dewu', 'user', 'get', 'me', '-a', 'default')
    expect(me.code).toBe(0)
    expect(me.env.data.id).toBe('2985655707')
    expect(meCalls).toHaveLength(1)
  })

  it('post list：纯 Node GET uhomepage/contents，归一化 Item[]，游标 data.lastId', async () => {
    restoreFetch = stubFetchRefuseAll()
    const calls = mock({
      '/sns-rec/v1/uhomepage/contents': (p) => {
        expect(p.url).toContain('userId=10000001')
        expect(p.url).toContain('limit=2')
        return json(fixture('uhomepage_contents.json'))
      },
    })
    const r = await cli('dewu', 'post', 'list', '10000001', '--limit', '2')
    expect(r.code).toBe(0)
    expect(r.env.data).toHaveLength(2)
    expect(r.env.data[0]).toMatchObject({
      id: '600000001',
      kind: 'video',
      url: 'https://www.dewu.com/trend/600000001',
      title: '测试帖子标题：一双平价篮球鞋的日常体验',
      author: { id: '20000001', name: '测试作者甲' },
      created_at: '2026-10-03T12:00:00+08:00',
    })
    expect(r.env.data[0].stats).toEqual({ views: 7623, likes: 54, comments: 15, collects: 40, shares: 6 })
    expect(r.env.data[1].kind).toBe('image')
    expect(r.env.page).toEqual({ cursor: '600000001', has_more: true })
    // 翻页：游标作为 lastId 原样传回
    const p2Calls: PreparedRequest[] = []
    mock({
      '/sns-rec/v1/uhomepage/contents': (p) => {
        p2Calls.push(p)
        return json(fixture('uhomepage_contents_p2.json'))
      },
    })
    const r2 = await cli('dewu', 'post', 'list', '10000001', '--limit', '1', '--cursor', '600000001')
    expect(r2.code).toBe(0)
    expect(r2.env.data.map((x: any) => x.id)).toEqual(['600000003'])
    // p2 的 lastId 有下一页；这里的 fixture lastId 存在 → has_more true
    expect(r2.env.page).toEqual({ cursor: '600000003', has_more: true })
    expect(new URL(p2Calls[0]!.url).searchParams.get('lastId')).toBe('600000001')
  })

  it('post list：省略 user → me（未登录 AUTH_REQUIRED；有登录态走自己的 userId）', async () => {
    restoreFetch = stubFetchRefuseAll()
    // 游客：me 需要 JWT 里的 userId → AUTH_REQUIRED
    const guest = await cli('dewu', 'post', 'list')
    expect(guest.code).toBe(3)
    expect(guest.env.error).toMatchObject({ code: 'AUTH_REQUIRED' })
    // 登录后：me → JWT userId（合成 JWT userId 2985655707）
    await importedDefault()
    const calls = mock({
      '/sns-rec/v1/uhomepage/contents': (p) => {
        expect(p.url).toContain('userId=2985655707')
        return json(fixture('uhomepage_contents.json'))
      },
    })
    const r = await cli('dewu', 'post', 'list', '-a', 'default')
    expect(r.code).toBe(0)
    expect(calls).toHaveLength(1)
  })

  it('user following / followers：纯 Node follow-list / fans-list，归一化 User[]', async () => {
    restoreFetch = stubFetchRefuseAll()
    const calls = mock({
      '/sns-user-biz/v1/user/follow-list': (p) => {
        expect(p.url).toContain('userId=10000001')
        return json(fixture('follow_list.json'))
      },
      '/sns-user-biz/v1/user/fans-list': (p) => {
        expect(p.url).toContain('userId=10000001')
        return json(fixture('fans_list.json'))
      },
    })
    const following = await cli('dewu', 'user', 'following', '10000001')
    expect(following.code).toBe(0)
    expect(following.env.data).toHaveLength(2)
    expect(following.env.data[0]).toMatchObject({ id: '20000002', name: '测试用户乙', avatar: 'https://img.dewu.com/dewu/test/user-2.jpg' })
    expect(following.env.page).toEqual({ cursor: '9800000001', has_more: true })
    const followers = await cli('dewu', 'user', 'followers', '10000001', '--limit', '1')
    expect(followers.code).toBe(0)
    expect(followers.env.data).toHaveLength(1)
    expect(followers.env.data[0]).toMatchObject({ id: '20000004', name: '测试用户丁' })
    // 关注列表翻页：lastId 游标
    mock({
      '/sns-user-biz/v1/user/follow-list': (p) => {
        expect(p.url).toContain('lastId=9800000001')
        return json(fixture('follow_list.json'))
      },
    })
    const p2 = await cli('dewu', 'user', 'following', '10000001', '--cursor', '9800000001')
    expect(p2.code).toBe(0)
    expect(p2.env.data).toHaveLength(2)
    expect(calls).toHaveLength(2)
  })

  it('keyword suggest：纯 Node POST lexicon/v2/suggestion（body 照 App 反编译），输出 Keyword[]', async () => {
    const calls = mock({
      '/api/v1/app/search/lexicon/v2/suggestion': (p) => {
        expect(p.method).toBe('POST')
        const body = JSON.parse(String(p.body))
        expect(body).toMatchObject({ title: '篮球', contentGuideType: '0', suggestSource: 'search', searchSource: 'search', ext: {} })
        return json(fixture('suggestion.json'))
      },
    })
    const r = await cli('dewu', 'keyword', 'suggest', '篮球')
    expect(r.code).toBe(0)
    expect(r.env.data).toEqual([
      { text: '测试篮球鞋男款', heat: null },
      { text: '测试足球鞋', heat: null },
    ])
    // 缺关键词 USAGE（先校验后执行，不发请求）
    const after = calls.length
    const miss = await cli('dewu', 'keyword', 'suggest', '')
    expect(miss.code).toBe(2)
    expect(miss.env.error).toMatchObject({ code: 'USAGE' })
    expect(calls).toHaveLength(after)
  })

  it('keyword hot：纯 Node GET rank_words，热榜拍平成 Keyword[]', async () => {
    guardSender()
    const calls = mock({
      '/api/v1/app/search/lexicon/v1/rank_words': () => json(fixture('rank_words.json')),
    })
    const r = await cli('dewu', 'keyword', 'hot')
    expect(r.code).toBe(0)
    expect(r.env.data).toEqual([
      { text: '测试羽绒服', heat: null },
      { text: '测试板鞋', heat: null },
      { text: '测试潮玩盲盒', heat: null },
    ])
    expect(calls).toHaveLength(1)
  })

  it('item related：纯 Node POST similar-spu-list（spuId），归一化 Item[]；一次取全无翻页', async () => {
    const calls = mock({
      '/api/v1/app/index/ice/similar/similar-spu-list': (p) => {
        expect(p.method).toBe('POST')
        expect(JSON.parse(String(p.body)).spuId).toBe(105000001)
        return json(fixture('similar_spu_list.json'))
      },
    })
    const r = await cli('dewu', 'item', 'related', '105000001')
    expect(r.code).toBe(0)
    expect(r.env.data).toHaveLength(2)
    expect(r.env.data[0]).toMatchObject({
      id: '105000010',
      kind: 'goods',
      url: 'https://www.dewu.com/router/goods/Index?productId=105000010',
      title: '测试品牌 A 实战篮球鞋 皮面防水休闲款',
      price: { amount: 129, currency: 'CNY' },
    })
    expect(r.env.page).toEqual({ cursor: null, has_more: false })
    // 商品页链接也可以
    const byUrl = await cli('dewu', 'item', 'related', 'https://www.dewu.com/router/goods/Index?productId=105000001')
    expect(byUrl.code).toBe(0)
    // 非得物链接 USAGE
    const bad = await cli('dewu', 'item', 'related', 'https://other.example.com/goods/105000001')
    expect(bad.code).toBe(2)
    expect(bad.env.error).toMatchObject({ code: 'USAGE' })
  })

  it('comment list --product：纯 Node GET dp/content/folded-list，归一化 Comment[]；游标翻页', async () => {
    restoreFetch = stubFetchRefuseAll()
    const calls = mock({
      '/sns-rec/v1/dp/content/folded-list': (p) => {
        expect(p.url).toContain('entryId=105000001')
        expect(p.url).toContain('spuId=105000001')
        return json(fixture('folded_list.json'))
      },
    })
    const r = await cli('dewu', 'comment', 'list', '105000001', '--product')
    expect(r.code).toBe(0)
    expect(r.env.data).toHaveLength(2)
    expect(r.env.data[0]).toMatchObject({
      id: '700000001',
      item_id: '105000001',
      parent_id: null,
      author: { id: '20000005', name: '测试用户戊' },
      text: '这双鞋整体不错，日常通勤穿很舒服。',
      created_at: '2026-11-18T19:06:40+08:00',
    })
    expect(r.env.data[0].media).toHaveLength(1)
    expect(r.env.data[0].media![0]).toMatchObject({ type: 'image' })
    // 游标是服务端下发的原样 JSON 字符串（--limit 截在页中时带 #skip）
    expect(r.env.page).toEqual({ cursor: '{"es":"1795000000|700000001"}', has_more: true })
    // 翻页：lastId 原样传回
    const foldedCalls: PreparedRequest[] = []
    mock({
      '/sns-rec/v1/dp/content/folded-list': (p) => {
        foldedCalls.push(p)
        return json(fixture('folded_list_p2.json'))
      },
    })
    const r2 = await cli('dewu', 'comment', 'list', '105000001', '--product', '--cursor', '{"es":"1795000000|700000001"}')
    expect(r2.code).toBe(0)
    expect(r2.env.data.map((x: any) => x.id)).toEqual(['700000003'])
    // p2 的 lastId 为 null → 无下一页
    expect(r2.env.page).toEqual({ cursor: null, has_more: false })
    expect(new URL(foldedCalls[0]!.url).searchParams.get('lastId')).toBe('{"es":"1795000000|700000001"}')
    // 商品 URL 自动按商品处理（不需要 --product）
    const byUrl = await cli('dewu', 'comment', 'list', 'https://www.dewu.com/router/goods/Index?productId=105000001')
    expect(byUrl.code).toBe(0)
    expect(byUrl.env.data).toHaveLength(1)
  })
})

// ---- 真实 wire 语料对拍（本机私有上游；CI 与公开仓库不运行） ----

const DEWUAPIS = process.env.DEWUAPIS_HOME ?? join(homedir(), 'Documents/workspace/DewuApis')
const wireAsset = (name: string) => JSON.parse(readFileSync(join(DEWUAPIS, 'assets', name), 'utf8'))

describe.skipIf(!existsSync(join(DEWUAPIS, 'assets', 'wire-pairs.json')))('dewu wire 真值对拍（本地 DEWUAPIS_HOME）', () => {
  // 合成语料自带 uuid（2026-11-30 起上游已脱敏，不再依赖 session-live.json）
  // 惰性读取：describe 回调在收集阶段就会执行（跳过的组也一样），这里读文件会在 CI 上 ENOENT
  const wireUuid = (): string => wireAsset('wire-pairs.json')[0].uuid

  it('GET 组：14 条 newSign 逐字节（M117 公式）', () => {
    const wire = wireAsset('wire-pairs.json')
    let ok = 0
    for (const p of wire) {
      const q: [string, string][] = [...new URL(p.url).searchParams]
      expect(q.at(-1)![0]).toBe('newSign')
      const [s] = sign.newSignQuery(q.filter(([k]) => k !== 'newSign'), String(p.ts), wireUuid())
      expect(s, p.url).toBe(p.newSign)
      ok++
    }
    expect(ok).toBe(14)
  })

  it('POST 组：3 条 body newSign 逐字节（bw-wire-pairs）', () => {
    const bw = wireAsset('bw-wire-pairs.json')
    const posts = bw.filter((p: any) => p.method === 'POST')
    expect(posts).toHaveLength(3)
    for (const p of posts) {
      const body = JSON.parse(p.body)
      const want = body.newSign
      delete body.newSign
      expect(sign.newSign(body, wireUuid())[0], p.url).toBe(want)
    }
  })

  it('canon-pairs：canonical → newSign（容差 6 条 ts 竞态，与上游一致）', () => {
    const pairs = wireAsset('canon-pairs.json').filter((p: any) => p.newSign)
    const ok = pairs.filter((p: any) => sign.newSignFromCanonical(p.canonical)[0] === p.newSign).length
    expect(ok).toBeGreaterThanOrEqual(pairs.length - 6)
    expect(pairs.length).toBeGreaterThan(30)
  })

  it('头形态：静态头逐字节、ltk 41 字符、dhw 52 hex 且 [25]=5、GET 头不带 newSign', () => {
    const wire = wireAsset('wire-pairs.json')
    for (const p of wire) {
      const h = p.headers
      expect(h.SK).toBe(wire[0].headers.SK)
      expect(h.timestamp).toBe(String(p.ts))
      expect(h['X-Auth-Token']).toMatch(/^Bearer /)
      expect('newSign' in h).toBe(false)
      expect(p.url.endsWith('newSign=' + p.newSign)).toBe(true)
      expect(h.ltk).toMatch(/^.{41}$/)
      expect(h.dhw[25]).toBe('5')
    }
  })
})
