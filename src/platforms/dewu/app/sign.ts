import { createCipheriv, createHash } from 'node:crypto'
import { compactJson, jsonLoads, parseQsl, pyFloatStr } from '../../../core/py.js'
import type { Scalar } from '../../../core/py.js'

/**
 * 得物 newSign（每请求 32hex）与 sendCaptcha form sign 的纯算实现。
 * 上游：DewuApis/dewu_utils/sign.py（公式权威，见其 docstring；终验 POST 54/54、
 * GET wire 14/14、sign594 oracle 15/15、mobile 7/7）。
 *
 * 管线：canonical → AES-128-ECB-PKCS7(key) → b64 文本 → md5 → 32hex。
 * - POST canonical =（body 字段 − newSign）∪ {uuid}，ASCII 键序 key+value 无分隔直拼，空值也参与；
 *   嵌套：字符串带引号、数字布尔原样、数组去外层方括号逗号连接、dict 紧凑 JSON。
 * - GET canonical =（query − newSign）∪ {loginToken:'', platform, timestamp, uuid, v}，
 *   全值按字符串参与；canonical 的 timestamp 必须与请求头 timestamp 同值。
 * - form（sendCaptcha）sign = md5(form594 canonical + 尾常量)。
 */

/** AES-128-ECB 密钥（ASCII）：VM tag532（192 位常量位串反推）。 */
const AES_KEY = Buffer.from('d245a0ba8d678a61', 'ascii')
/** sendCaptcha/unionLogin 手机号加盐密钥（ASCII；「加盐 MD5」假设已证伪，是 AES）。 */
const MOBILE_AES_KEY = Buffer.from('mobile0123456789', 'ascii')
/** tag594 form sign 的尾常量（VM 内部产出，设备级恒定）。 */
export const SIGN_TAIL = '3542e676b4c80983f6131cdfe577ac9b'

export const PLATFORM = 'android'
export const V = '6.4.5'

function md5Hex(text: string): string {
  return createHash('md5').update(text, 'utf8').digest('hex')
}

/** AES-128-ECB-PKCS7 加密（= VM tag532）。Python 的 pad = 16 - len % 16（满块也补 16）。 */
function aesEcb(plain: Uint8Array, key: Buffer): Buffer {
  const n = 16 - (plain.length % 16)
  const padded = Buffer.concat([Buffer.from(plain), Buffer.alloc(n, n)])
  const cipher = createCipheriv(`aes-128-ecb`, key, null)
  cipher.setAutoPadding(false)
  return Buffer.concat([cipher.update(padded), cipher.final()])
}

/** sendCaptcha 的 mobile / unionLogin 的 userName（请求侧）：hex(AES) 小写 + '_1'；空串直接 '_1'。 */
export function mobileCipher(phone: string): string {
  if (!phone) return '_1'
  const raw = Buffer.from(phone, 'utf8')
  const n = 16 - (raw.length % 16)
  const padded = Buffer.concat([raw, Buffer.alloc(n, n)])
  const cipher = createCipheriv('aes-128-ecb', MOBILE_AES_KEY, null)
  cipher.setAutoPadding(false)
  return Buffer.concat([cipher.update(padded), cipher.final()]).toString('hex') + '_1'
}

/** body / 表单字段值的扁平化（canonical 拼法），与上游 _flat_value 一致。 */
function flatValue(v: unknown): string {
  if (typeof v === 'boolean') return v ? 'true' : 'false'
  if (typeof v === 'number') return Number.isInteger(v) ? String(v) : pyFloatStr(v)
  if (Array.isArray(v)) return v.map(nestedValue).join(',')
  if (v != null && typeof v === 'object') return compactJson(v)
  // 字符串原样；null 按 Python str(None) 的写法（正常 body 里不会出现）
  return v == null ? 'None' : String(v)
}

function nestedValue(v: unknown): string {
  if (typeof v === 'string') return '"' + v + '"'
  return flatValue(v)
}

/** ASCII 键序 key+value 直拼。 */
function joinSorted(fields: Record<string, string>): string {
  return Object.keys(fields)
    .sort()
    .map((k) => k + fields[k]!)
    .join('')
}

/**
 * POST canonical =（body 字段 − newSign）∪ {uuid}。
 * body 可以是对象，也可以是 JSON 字符串（与上游一致）。
 */
export function buildCanonical(body: unknown, uuid: string): string {
  if (body == null || body === '') throw new Error('canonical 需要 body（GET 类接口的签名形态见 queryCanonical）')
  const parsed: Record<string, unknown> = typeof body === 'string' ? jsonLoads(body) : (body as Record<string, unknown>)
  const fields: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(parsed)) if (k !== 'newSign') fields[k] = v
  fields['uuid'] = uuid
  const flat: Record<string, string> = {}
  for (const [k, v] of Object.entries(fields)) flat[k] = flatValue(v)
  return joinSorted(flat)
}

/** （newSign 32hex, b64 文本）。 */
export function newSignFromCanonical(canonical: string): [string, string] {
  const b64 = aesEcb(Buffer.from(canonical, 'utf8'), AES_KEY).toString('base64')
  return [md5Hex(b64), b64]
}

/** POST 完整链：body →（newSign, canonical, b64）。 */
export function newSign(body: unknown, uuid: string): [string, string, string] {
  const canonical = buildCanonical(body, uuid)
  const [sign, b64] = newSignFromCanonical(canonical)
  return [sign, canonical, b64]
}

export type QueryInput = Record<string, Scalar> | [string, Scalar][]

/**
 * GET canonical =（query − newSign）∪ {loginToken, platform, timestamp, uuid, v}。
 * query 值全部按字符串参与（parse_qsl 语义，空值保留）；ts 为 13 位毫秒串，
 * canonical 与请求头 timestamp 必须同值。
 * loginToken 默认空串（上游 wire 14/14 真值）；identity GET（2026-12-05 无设备实测，
 * rank_words 严格校验）传真实 duloginToken——它不进 URL query，只在 canonical 与
 * duloginToken 头里。
 */
export function queryCanonical(
  query: QueryInput,
  ts: string | number,
  uuid: string,
  platform = PLATFORM,
  v = V,
  loginToken = '',
): string {
  const pairs = Array.isArray(query) ? query : Object.entries(query)
  const fields: Record<string, string> = {}
  for (const [k, val] of pairs) if (k !== 'newSign') fields[k] = String(val)
  if (!('loginToken' in fields)) fields['loginToken'] = loginToken
  if (!('platform' in fields)) fields['platform'] = platform
  if (!('timestamp' in fields)) fields['timestamp'] = String(ts)
  if (!('uuid' in fields)) fields['uuid'] = uuid
  if (!('v' in fields)) fields['v'] = v
  return joinSorted(fields)
}

/** GET 完整链：query + ts →（newSign, canonical, b64）。 */
export function newSignQuery(query: QueryInput, ts: string | number, uuid: string, platform = PLATFORM, v = V): [string, string, string] {
  const canonical = queryCanonical(query, ts, uuid, platform, v)
  const [sign, b64] = newSignFromCanonical(canonical)
  return [sign, canonical, b64]
}

/**
 * tag594 的 canonical =（form 字段）∪ {loginToken:'', platform:'android', uuid, v:'6.4.5'}，
 * ASCII 键序 key+value 直拼（与 GET canonical 的差异：无 timestamp）。
 */
export function form594Canonical(form: Record<string, string>, uuid: string): string {
  const fields: Record<string, string> = { ...form }
  if (!('loginToken' in fields)) fields['loginToken'] = ''
  if (!('platform' in fields)) fields['platform'] = PLATFORM
  if (!('uuid' in fields)) fields['uuid'] = uuid
  if (!('v' in fields)) fields['v'] = V
  return joinSorted(fields)
}

/**
 * sendCaptcha 的 sign 字段（= RequestUtils.i = NCall.IL tag 594）：
 * md5(form594Canonical(map) + SIGN_TAIL)。map 为参与签名的字段集
 * （typeId/riskTypeId/mobile/cipherParam/countryCode，不含 msgType）。
 */
export function formSign(form: Record<string, string>, tail = SIGN_TAIL, uuid: string): string {
  return md5Hex(form594Canonical(form, uuid) + tail)
}

/** 从 URL 里拆出 query 对（parse_qsl 语义，空值保留）。 */
export function queryOfUrl(url: string): [string, string][] {
  const i = url.indexOf('?')
  return i < 0 ? [] : parseQsl(url.slice(i + 1))
}
