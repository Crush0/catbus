import { describe, expect, it } from 'vitest'
import {
  DEWU_CORE_33HEX,
  core36,
  makeBssm,
  freshBssm,
  splitBssm,
  verifyBssm,
} from '../src/platforms/dewu/app/bssm.js'

/**
 * 得物 bssm 纯 Node 生成器。真值来自 UNIDBG.md R12 的真机帧（r4/pairs 的 adi 明文里
 * 抓到的 smid：3 次 bootstrap 时间戳各异、core36 恒等），逐字节复核。
 * 服务端家族用例（1a0）来自同一帧的第二态（服务端签发，尾 12 非本地 md5）。
 */
describe('dewu bssm（纯 Node 生成，R12 真机帧对拍）', () => {
  // [ts14, 期望的 62 字符 bssm]
  const frames: [string, string][] = [
    ['20261207171406', '20261207171406970244831fd73f4510cc8975848e72c200a0c5cb424fd4ff'],
    ['20261207171955', '20261207171955970244831fd73f4510cc8975848e72c200a05f7c61ad50f7'],
    ['20261207172412', '20261207172412970244831fd73f4510cc8975848e72c200a0a22c3f1bdb4f'],
  ]

  it('makeBssm 逐字节复现真机帧', () => {
    for (const [ts14, want] of frames) expect(makeBssm(ts14)).toBe(want)
  })

  it('core36 = 33hex 核 + 本地家族 0a0', () => {
    expect(DEWU_CORE_33HEX).toHaveLength(33)
    expect(core36()).toBe(`${DEWU_CORE_33HEX}0a0`)
    expect(core36()).toHaveLength(36)
  })

  it('verifyBssm：本地家族命中，服务端家族（1a0）恒 false', () => {
    for (const [, bssm] of frames) expect(verifyBssm(bssm)).toBe(true)
    const server = '20261207171406' + 'f7ad8627dd6b9115b6a4a7762eeb0fc48' + '1a0' + 'c5cb424fd4ff'
    expect(splitBssm(server)?.family).toBe('1a0')
    expect(verifyBssm(server)).toBe(false)
  })

  it('输入校验与 freshBssm 形状', () => {
    expect(() => makeBssm('2026')).toThrow(/ts14/)
    expect(() => makeBssm('20261207171406', 'xyz')).toThrow(/设备核/)
    const now = new Date('2026-12-08T09:30:08+08:00')
    const fresh = freshBssm(now)
    expect(fresh.slice(0, 14)).toBe('20261208093008')
    expect(fresh).toHaveLength(62)
    expect(verifyBssm(fresh)).toBe(true)
    expect(splitBssm('not-a-bssm')).toBeNull()
  })
})
