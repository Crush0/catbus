import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { staticFile } from '../../../core/paths.js'

/**
 * 得物 6.4.5 dhw 请求头（52 hex 字符）纯算实现。
 * 上游：DewuApis/dewu_utils/dhw.py（终验 canon→B 4/4、rin→B 12/12、wire dhw[25]='5' 14/14）。
 *
 *   msg  = canon ‖ 'bcd66d' ‖ uuid[0:10]
 *   x0   = wordrev(md5(msg))
 *   fout = SM4 型 32 轮变体（x0, blk128）——自研 S 盒（cm-sbox.json），轮密钥 0x2157D1C4^W[g]
 *   rin  = wordrev(fout)
 *   C8   = tbl16[0:8] ⊕ (LE(P2)[0:4] ‖ LE(P1)[0:4])
 *   digest16 = (C8 ‖ rev8(C8)) ⊕ rin ⊕ Q
 *   out26 = 插'0'（nibble 流，消费 {7,10,16,21} 后）‖ C8
 *   dhw  = hex(out26) ⊕ ks[0:52] ⊕ ks[0:52]，第 25 字节再 ⊕0x05 → 恒 '5'
 *
 * 会话材料（ks/blk128/tbl16）不全时 dhw 跳过不发（与上游一致）。
 */

/** msg 的固定盐：'bcd66d' + 缺省 uuid 前 10 位（uuid 全 16 位里的前 10 位）。 */
const SALT_HEAD = 'bcd66d'
const DEFAULT_Q = 'dfe1f4b0fb942c37'
export const INS_AFTER = [7, 10, 16, 21]
const K32 = 0x2157d1c4

let sboxCache: Uint8Array | undefined

function sbox(): Uint8Array {
  if (!sboxCache) {
    const list = JSON.parse(readFileSync(staticFile('dewu', 'cm-sbox.json'), 'utf8')) as number[]
    sboxCache = Uint8Array.from(list)
  }
  return sboxCache
}

function rol32(x: number, n: number): number {
  x &= 0xffffffff
  return ((x << n) | (x >>> (32 - n))) & 0xffffffff
}

function T(v: number): number {
  const s = sbox()
  const b = [s[(v >>> 24) & 0xff]!, s[(v >>> 16) & 0xff]!, s[(v >>> 8) & 0xff]!, s[v & 0xff]!]
  const w = ((b[0]! << 24) | (b[1]! << 16) | (b[2]! << 8) | b[3]!) >>> 0
  return (w ^ rol32(w, 2) ^ rol32(w, 10) ^ rol32(w, 18) ^ rol32(w, 24)) >>> 0
}

/** SM4 型 32 轮变体（= libsga module+0x34d78）：自定义 S 盒 + 轮密钥 0x2157D1C4^W[g]，字序小端。 */
export function sm4Variant32(plain16: Uint8Array, block128: Uint8Array): Uint8Array {
  const W: number[] = []
  for (let g = 0; g < 32; g++) W.push(new DataView(block128.buffer, block128.byteOffset + 4 * g, 4).getUint32(0, true))
  const X: number[] = []
  for (let g = 0; g < 4; g++) X.push(new DataView(plain16.buffer, plain16.byteOffset + 4 * g, 4).getUint32(0, true))
  for (let g = 0; g < 32; g++) {
    const t = (X[g + 1]! ^ X[g + 2]! ^ X[g + 3]! ^ ((K32 ^ W[g]!) >>> 0)) >>> 0
    X.push((X[g]! ^ T(t)) >>> 0)
  }
  const out = new Uint8Array(16)
  const view = new DataView(out.buffer)
  // X[32:36] 逆序、每个字按小端写回
  for (let i = 0; i < 4; i++) view.setUint32(4 * i, X[35 - i]!, true)
  return out
}

/** dword 内字节反转（0x36408-0x36510）；长度不是 4 的倍数时只处理 4 的整倍数部分（与上游一致）。 */
export function wordrev(b: Uint8Array): Uint8Array {
  const n = Math.floor(b.length / 4) * 4
  const o = new Uint8Array(n)
  for (let i = 0; i < n; i += 4) for (let j = 0; j < 4; j++) o[i + j] = b[i + 3 - j]!
  return o
}

function xor(a: Uint8Array, b: Uint8Array): Uint8Array {
  const o = new Uint8Array(a.length)
  for (let i = 0; i < a.length; i++) o[i] = a[i]! ^ b[i]!
  return o
}

function nib(b: Uint8Array): number[] {
  const o: number[] = []
  for (const x of b) o.push(x >> 4, x & 15)
  return o
}

function denib(list: number[]): Uint8Array {
  const o = new Uint8Array(Math.floor(list.length / 2))
  for (let i = 0; i + 1 < list.length; i += 2) o[i / 2] = (list[i]! << 4) | list[i + 1]!
  return o
}

/** rin：x0 = wordrev(md5(canon ‖ 'bcd66d' ‖ uuid[0:10])) → SM4 变体 → wordrev。 */
export function rinFromCanon(canon: string, uuid: string, blk128: Uint8Array): Uint8Array {
  const dig = createHash('md5')
    .update(Buffer.concat([Buffer.from(canon, 'utf8'), Buffer.from(SALT_HEAD + uuid.slice(0, 10), 'utf8')]))
    .digest()
  return wordrev(sm4Variant32(wordrev(dig), blk128))
}

/** 「链值」8B：tbl16 前 8B ⊕（P2 低 4B ‖ P1 低 4B），指针按 8 字节小端取低 4 字节。 */
export function c8Of(p1: number, p2: number, tbl16: Uint8Array): Uint8Array {
  const pm = new Uint8Array(8)
  new DataView(pm.buffer).setUint32(0, p2 >>> 0, true)
  new DataView(pm.buffer).setUint32(4, p1 >>> 0, true)
  return xor(tbl16.subarray(0, 8), pm)
}

/** nibble 流在 {7,10,16,21} 之后插 '0'，再并回字节流，尾部拼 C8。 */
export function out26(rin: Uint8Array, c8: Uint8Array, insAfter: readonly number[] = INS_AFTER): Uint8Array {
  const digest = xor(xor(Buffer.concat([c8, Buffer.from([...c8].reverse())]), rin), Buffer.from(DEFAULT_Q, 'ascii'))
  const n = nib(digest)
  const f: number[] = []
  for (let j = 0; j < n.length; j++) {
    f.push(n[j]!)
    if (insAfter.includes(j)) f.push(0)
  }
  return Buffer.concat([denib(f), c8])
}

export interface DhwMaterials {
  ks: Uint8Array
  blk128: Uint8Array
  tbl16: Uint8Array
}

/** 完整 dhw：canonical + 会话材料 + 每调用指针 → 52 hex 字符。 */
export function dhwFull(
  canon: string,
  uuid: string,
  materials: DhwMaterials,
  p1: number,
  p2: number,
  insAfter: readonly number[] = INS_AFTER,
): string {
  const rin = rinFromCanon(canon, uuid, materials.blk128)
  const o = out26(rin, c8Of(p1, p2, materials.tbl16), insAfter)
  const hex = Buffer.from(o).toString('hex')
  const x = Buffer.from(hex, 'ascii')
  x[25] ^= 0x05
  return x.toString('ascii')
}
