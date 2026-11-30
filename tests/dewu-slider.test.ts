import { describe, expect, it } from 'vitest'
import { CatbusError } from '../src/core/errors.js'
import { setLoginUi } from '../src/core/login.js'
import type { HandlerContext } from '../src/core/registry.js'
import { makeCtx } from './golden.js'
import { isRenderableChallenge, isSliderChallenge, serveSliderManual, withSliderRetry } from '../src/platforms/dewu/app/slider-manual.js'

/** 485 滑块错误(client.send 的形态)。 */
function sliderError(sessionId: string): CatbusError {
  return new CatbusError('RISK_CONTROL', '请校验验证码', { detail: { kind: 'captcha', code: 485, sessionId } })
}

const SID = 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8S9t0U1v2W3x4Y5z6A7b8C9d0E1f2G3h4I5j6K7l8'

describe('dewu 滑块人工兜底', () => {
  it('isSliderChallenge:只认 kind=captcha + code=485 + sessionId', () => {
    expect(isSliderChallenge(sliderError(SID))).toBe(true)
    expect(isSliderChallenge(new CatbusError('RISK_CONTROL', '限频', { detail: { kind: 'rate_limit', code: 460 } }))).toBe(false)
    expect(isSliderChallenge(new CatbusError('RISK_CONTROL', '滑块', { detail: { kind: 'captcha', code: 485, sessionId: '' } }))).toBe(false)
    expect(isSliderChallenge(new CatbusError('UPSTREAM', '其他'))).toBe(false)
    expect(isSliderChallenge(new Error('x'))).toBe(false)
  })

  it('serveSliderManual:页面含 sessionId,POST /done 兑现', async () => {
    const s = await serveSliderManual(SID, { port: 0 })
    try {
      const html = await (await fetch(`${s.url}/`)).text()
      expect(html).toContain('滑块')
      expect(html).toContain(SID)
      const pending = s.done.then(() => 'done')
      const post = await fetch(`${s.url}/done`, { method: 'POST' })
      expect(await post.json()).toEqual({ ok: true })
      expect(await pending).toBe('done')
    } finally {
      await s.close()
    }
  })

  it('isRenderableChallenge:H5 控件自取挑战(/captcha/call),任意形态都可起页', () => {
    expect(isRenderableChallenge({ sessionId: SID, bgList: ['https://davstatic.dewu.com/x.jpg'] })).toBe(true)
    expect(isRenderableChallenge({ sessionId: SID, type: 2 })).toBe(true)
    expect(isRenderableChallenge(undefined)).toBe(true)
  })

  it('serveSliderManual:页面加载 H5 控件(pyuntu.js)并注入 pceptor 同形态 config;/bridge 可采信封', async () => {
    const challenge = { sessionId: SID, type: 2, bgList: ['https://davstatic.dewu.com/bg.jpg'] }
    const s = await serveSliderManual(SID, { port: 0, challenge })
    try {
      const html = await (await fetch(`${s.url}/`)).text()
      expect(html).toContain('davstatic.dewu.com/pyuntu.js')
      expect(html).toContain('dewuCap(cfg)')
      expect(html).toContain('davstatic.dewu.com/bg.jpg')
      expect(html).toContain(`"sessionId":"${SID}"`)
      expect(html).toContain('"sumei":""')
      // success 自动确认:/done 自动兑现;error 回调保底提示
      expect(html).toContain("cfg.success = function(){")
      expect(html).toContain("cfg.error = function(){")
      const bridge = await fetch(`${s.url}/bridge`, { method: 'POST', body: '{"d":"x"}' })
      expect(await bridge.json()).toEqual({ ok: true })
    } finally {
      await s.close()
    }
  })

  it('serveSliderManual:tokens 透传进控件 info(pceptor 同字段)', async () => {
    const s = await serveSliderManual(SID, { port: 0, tokens: { duToken: 'tok-1', 'X-Auth-Token': 'x-1' } })
    try {
      const html = await (await fetch(`${s.url}/`)).text()
      expect(html).toContain('"duToken":"tok-1"')
      expect(html).toContain('"X-Auth-Token":"x-1"')
    } finally {
      await s.close()
    }
  })

  it('serveSliderManual:config 内 </script> 被转义,不会截断页面脚本', async () => {
    const s = await serveSliderManual(SID, { port: 0, challenge: { sessionId: SID, image: '</script><script>alert(1)</script>' } })
    try {
      const html = await (await fetch(`${s.url}/`)).text()
      const scripts = html.split('<script>').length
      // 注入的 </script> 被写成 <\/script>,页面 script 块数量不变(shim+cdn+config 三块 + 内联两块)
      expect(html).toContain('<\\/script>')
      expect(scripts).toBeLessThanOrEqual(6)
    } finally {
      await s.close()
    }
  })

  it('withSliderRetry:485 后等确认再重试,成功返回;确认前不重发', async () => {
    const ctx: HandlerContext = makeCtx({ platform: 'dewu' })
    let calls = 0
    let linkUrl = ''
      const undo = setLoginUi({
        interactive: true,
        signal: new AbortController().signal,
        qrcode() {},
        link(url: string) {
          // 指引页一起来就自动「确认完成」,驱动重试
          linkUrl = url
          void fetch(`${url}/done`, { method: 'POST' })
        },
        prompt: async () => '',
      })
    try {
      let calls = 0
      let server: Awaited<ReturnType<typeof serveSliderManual>> | null = null
      const result = await withSliderRetry(ctx, async () => {
        calls++
        if (calls === 1) throw sliderError(SID)
        return 'ok'
      }, { port: 0 })
      expect(result).toBe('ok')
      expect(calls).toBe(2)
      expect(server).toBeNull()
    } finally {
      undo()
    }
  })

  it('withSliderRetry:非交互终端直接报 RISK_CONTROL,不重发', async () => {
    const ctx: HandlerContext = makeCtx({ platform: 'dewu' })
    let calls = 0
    await expect(withSliderRetry(ctx, async () => {
      calls++
      throw sliderError(SID)
    }, { port: 0 })).rejects.toMatchObject({ code: 'RISK_CONTROL' })
    expect(calls).toBe(1)
  })

  it('withSliderRetry:无 detail.sessionId 的 485 原样透传', async () => {
    const ctx: HandlerContext = makeCtx({ platform: 'dewu' })
    await expect(withSliderRetry(ctx, async () => {
      throw new CatbusError('RISK_CONTROL', '滑块', { detail: { kind: 'captcha', code: 485 } })
    }, { port: 0 })).rejects.toMatchObject({ code: 'RISK_CONTROL' })
  })
})
