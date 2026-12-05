import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { staticFile } from '../../../core/paths.js'

/**
 * 得物 6.4.5 ltk 请求头（41 字符）纯算实现。
 * 上游：DewuApis/dewu_utils/ltk.py（终验 1023/1024，wire 14/14）。
 *
 *   CAT(40) = b62(A,11) ‖ b62(ts,7) ‖ b62(N64,11) ‖ b62(U,11)
 *     W  = 62 字符字母表（数字小写大写）
 *     A  = 会话 a16（16hex，每会话注册）
 *     U  = uuid（设备稳定，JWT iss）
 *     N64 = md5(Build.MODEL + str(ts)).digest()[8:16] 大端（与会话态无关）
 *   TRN[c] = W[(K[c] + Σ a[c][p]·val(CAT[p])) mod 62]   K/40×40 系数 = ci-transform-matrix.json
 *   第 41 位 = ci-z1-c40.json[TRN[0:12]]
 *
 * 会话材料不全（无 a16）时 ltk 跳过不发（与上游一致）。
 */

const W_AL = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ'
const INDEX = new Map<string, number>([...W_AL].map((c, i) => [c, i]))

interface Matrix {
  K: string
  a: number[][]
}

let matrix: Matrix | undefined
let z1: Record<string, string> | undefined

function loadMatrix(): Matrix {
  matrix ??= JSON.parse(readFileSync(staticFile('dewu', 'ci-transform-matrix.json'), 'utf8')) as Matrix
  return matrix
}

function loadZ1(): Record<string, string> {
  z1 ??= JSON.parse(readFileSync(staticFile('dewu', 'ci-z1-c40.json'), 'utf8')) as Record<string, string>
  return z1
}

/** 整数 → W 字母表 base62（大端），左补 '0' 至 minlen。 */
export function b62(n: bigint | number, minlen = 0): string {
  let v = BigInt(n)
  let s = ''
  while (v) {
    s = W_AL[Number(v % 62n)]! + s
    v /= 62n
  }
  s = s || '0'
  return s.length < minlen ? s.padStart(minlen, '0') : s
}

/** W 字母表 base62 → 整数。 */
export function b62Val(s: string): bigint {
  let n = 0n
  for (const c of s) n = n * 62n + BigInt(INDEX.get(c)!)
  return n
}

/** N64 = md5(model + str(ts))[8:16] 大端 64bit。 */
export function n64(model: string, tsMs: number | string): bigint {
  const dig = createHash('md5').update(model + String(tsMs), 'utf8').digest()
  return BigInt('0x' + dig.subarray(8, 16).toString('hex'))
}

/** ltk 核心线性变换（= libszstone module 0x101460）。 */
export function transform(cat40: string, m: Matrix = loadMatrix()): string {
  const v = [...cat40].map((c) => INDEX.get(c)!)
  const out: string[] = []
  for (let c = 0; c < 40; c++) {
    let s = 0
    const row = m.a[c]!
    for (let p = 0; p < 40; p++) {
      const w = row[p]!
      if (w) s += v[p]! * w
    }
    out.push(W_AL[(s + INDEX.get(m.K[c]!)!) % 62]!)
  }
  return out.join('')
}

/** 第 41 位：查 z1 表（只收了线上实拍的 TRN 前缀；查不到时跳过 ltk）。 */
function tailOf(trn: string, z1: Record<string, string>): string | null {
  return z1[trn.slice(0, 12)] ?? null
}

/** 完整 ltk 头（41 字符）。a16 = 会话 16hex；uuid = 设备 16hex；model = dudeviceTrait。 */
export function ltk(tsMs: number | string, a16: string, uuid: string, model: string, z1: Record<string, string> = loadZ1()): string | null {
  const m = loadMatrix()
  const cat =
    b62(BigInt('0x' + a16), 11) + b62(BigInt(String(tsMs)), 7) + b62(n64(model, tsMs), 11) + b62(BigInt('0x' + uuid), 11)
  const trn = transform(cat, m)
  const tail = tailOf(trn, z1)
  return tail == null ? null : trn + tail
}

export const W_ALPHABET = W_AL
