import { createHash } from 'node:crypto'

/**
 * 得物 bssm（石window / 数美 smid）纯 Node 生成器（零设备、零模拟器）。
 * 定案来源：UNIDBG.md R12（公式闭合）+ R13（设备核固化）。见 UPSTREAM「设备核固化」节。
 *
 *   bssm = ts14 + core36 + md5_hex(ts14 + core36).slice(10, 22)
 *     ts14   = 14 位本地时间戳 YYYYMMDDhhmmss（新鲜度锚，服务端查新鲜度）
 *     core36 = <33hex 设备核> + 3 位家族后缀
 *              本地家族 "0a0"（尾 12 = 本地 md5，可离线生成）
 *              服务端家族 "1a0"（尾 12 由服务端签发，非本地 md5，本模块不产）
 *
 * 设备核（33hex）在 libGameVMP VM 内读设备指纹生成，是**设备级锚**：跨天、`pm clear`、
 * uuid(android_id) spoof、model 伪装都恒等（R12 敏感性），不随 uuid/sz_sk/ifaid/sid/counter 变。
 * 铸造工厂（`auth mint`）在同一模拟器镜像上跑、只 spoof `android_id=uuid`，核不变 —— 所以
 * 固化核对整个设备池通用：池内任意 (uuid×sz_sk) 的 bssm 都能用本模块按当前时钟纯 Node 现造。
 */

/** 固化设备核（33 位小写十六进制）。来源=模拟器镜像指纹锚，固化实验见 UPSTREAM / UNIDBG.md R13。 */
export const DEWU_CORE_33HEX = '970244831fd73f4510cc8975848e72c20'

/** 本地家族后缀（`0a0`）；服务端签发家族 `1a0` 的尾 12 非本地 md5，本模块不产。 */
export const DEWU_CORE_LOCAL_SUFFIX = '0a0'

const HEX33 = /^[0-9a-f]{33}$/
const HEX3 = /^[0-9a-f]{3}$/
const TS14 = /^\d{14}$/

const md5hex = (s: string): string => createHash('md5').update(s).digest('hex')

/** 组 core36（33hex 核 + 3 位家族后缀）。 */
export function core36(core33hex: string = DEWU_CORE_33HEX, suffix: string = DEWU_CORE_LOCAL_SUFFIX): string {
  if (!HEX33.test(core33hex)) throw new Error(`设备核必须是 33 位小写十六进制：${JSON.stringify(core33hex)}`)
  if (!HEX3.test(suffix)) throw new Error(`家族后缀必须是 3 位小写十六进制：${JSON.stringify(suffix)}`)
  return core33hex + suffix
}

/** 用 ts14 + 设备核造一枚新鲜 bssm（62 字符 = ts14(14) + core36(36) + tail12(12)）。 */
export function makeBssm(
  ts14: string,
  core33hex: string = DEWU_CORE_33HEX,
  suffix: string = DEWU_CORE_LOCAL_SUFFIX,
): string {
  if (!TS14.test(ts14)) throw new Error(`ts14 必须是 14 位数字时间戳：${JSON.stringify(ts14)}`)
  const c36 = core36(core33hex, suffix)
  return ts14 + c36 + md5hex(ts14 + c36).slice(10, 22)
}

/** 用当前本地时钟造一枚新鲜 bssm（本地家族）。 */
export function freshBssm(now: Date = new Date()): string {
  const p = (n: number, w = 2): string => String(n).padStart(w, '0')
  const ts14 =
    `${p(now.getFullYear(), 4)}${p(now.getMonth() + 1)}${p(now.getDate())}` +
    `${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`
  return makeBssm(ts14)
}

/** 拆一枚 bssm：{ ts14, core36, tail12, family }；格式不对返回 null。 */
export function splitBssm(
  bssm: string,
): { ts14: string; core36: string; tail12: string; family: string } | null {
  if (!/^\d{14}[0-9a-f]{48}$/.test(bssm)) return null
  return { ts14: bssm.slice(0, 14), core36: bssm.slice(14, 50), tail12: bssm.slice(50), family: bssm.slice(47, 50) }
}

/** 校验一枚本地家族 bssm 是否符合公式（服务端家族 `1a0` 恒 false，尾 12 非本地 md5）。 */
export function verifyBssm(bssm: string): boolean {
  const s = splitBssm(bssm)
  if (!s || s.family !== DEWU_CORE_LOCAL_SUFFIX) return false
  return md5hex(s.ts14 + s.core36).slice(10, 22) === s.tail12
}
