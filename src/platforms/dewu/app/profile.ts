import { readFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { CatbusError } from '../../../core/errors.js'
import { jsonLoads } from '../../../core/py.js'
import * as rand from '../../../core/rand.js'
import { cacheDir } from '../../../core/paths.js'
import { isoNow, readTextIfExists, writeFileAtomic } from '../../../core/fsutil.js'
import { finishLogin, freshCredential, smsLogin, type SmsIntermediate } from '../../../core/login.js'
import type { HandlerContext } from '../../../core/registry.js'
import type { Account, AuthStatus, DevicePoolRow } from '../../../core/schemas.js'
import { bareToken, DewuClient } from './client.js'
import { sendCaptcha, unionLogin } from './api.js'

/**
 * 本机设备材料库:设备身份（uuid/sz_sk/会话材料/shumeiid）是机器层面的，不随账号登出消失。
 * auth import / auth mint / auth logout（core 删除凭证前）写入 cache/dewu/；auth login 预检
 * 在账号缺材料时回填 —— 登出后直接重登，不用再 import。**池**形态（2026-12-06 起）：按 uuid
 * 去重存多套（每套都有服务端注册态：sz_sk 按各自 uuid 注册下发），auth rotate 在池内轮换
 * ——纯 Node 造不出新注册态（封印算法未闭合，UPSTREAM「sz_sk 下发通道」节），轮换的来源
 * 只能是已注册材料的集合。旧单份 app-device.json 首次读时自动迁入池。
 */
const DEVICE_STORE_FILE = () => join(cacheDir('dewu'), 'app-device.json')
const DEVICE_POOL_FILE = () => join(cacheDir('dewu'), 'app-device-pool.json')

/** 铸造工厂子进程：测试替换 `sys.python3`（与 tests/jimeng.test.ts 替换 dreamina 同一套做法）。 */
export const sys = {
  python3: (args: string[], options: { timeout: number; maxBuffer: number }): Promise<string> =>
    new Promise<string>((resolve, reject) => {
      execFile('python3', args, options, (err, stdout, stderr) => {
        if (err) reject(new Error(`${err.message}${stderr ? `｜stderr: ${String(stderr).slice(-400)}` : ''}`))
        else resolve(String(stdout))
      })
    }),
}

/**
 * 设备健康状态（2026-12-07 起，池的容量与寿命管理）：
 * - ok：可用；
 * - cooldown：被 403「设备环境异常」拉黑（设备层风控，优先级最高），约 3 小时静置自愈；
 *   cooldown_until 到点后读时惰性回 ok（不主动探测）；
 * - expired：材料结构缺关键键（uuid/sz_sk）或明确知道服务端注销——过期设备不再参与轮换。
 */
export type DeviceHealth = 'ok' | 'cooldown' | 'expired'

/** 403「设备环境异常」的冷却时长（毫秒）：连发探测被拉黑后静置自愈的实测窗口。 */
export const DEVICE_COOLDOWN_MS = 3 * 60 * 60 * 1000

/** 池内单套设备材料的记录：材料本体 + 入池时间 + 健康状态。 */
export interface DeviceEntry {
  saved_at: string
  device: Record<string, unknown>
  /** 健康状态；旧文件没有时视为 ok。 */
  health?: DeviceHealth
  /** cooldown 的截止时间（毫秒时间戳）；读时过点即视为 ok。 */
  cooldown_until?: number
  /** 进入 cooldown 的时间（毫秒时间戳），展示用。 */
  cooldown_at?: number
}

const hasUuidSk = (d: Record<string, unknown> | undefined): d is Record<string, unknown> =>
  !!d && typeof d.uuid === 'string' && !!d.uuid && typeof d.sk === 'string' && !!d.sk

/** 材料结构缺关键键（uuid/sz_sk）→ expired：服务端注册态以 uuid↔sz_sk 对为前提，缺一不可用。 */
const isExpiredEntry = (e: DeviceEntry): boolean => !hasUuidSk(e.device)

/** 惰性健康判断：cooldown 过点自动回 ok（纯本地判断，不主动探测服务端）。 */
function entryHealth(e: DeviceEntry, now = rand.now()): DeviceHealth {
  if (isExpiredEntry(e)) return 'expired'
  if (e.health === 'cooldown') return e.cooldown_until != null && e.cooldown_until > now ? 'cooldown' : 'ok'
  return e.health === 'expired' ? 'expired' : 'ok'
}

/** cooldown 的剩余毫秒（不在冷却中为 0）。 */
function cooldownRemaining(e: DeviceEntry, now = rand.now()): number {
  return entryHealth(e, now) === 'cooldown' && e.cooldown_until != null ? Math.max(0, e.cooldown_until - now) : 0
}

/** 冷却剩余时间的人话（USAGE 提示用）：`2小时13分`、`45分钟`、`30秒`。 */
export function fmtRemaining(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000))
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  if (h > 0) return m > 0 ? `${h}小时${m}分` : `${h}小时`
  if (m > 0) return `${m}分钟`
  return `${s}秒`
}

/** 把「过点」的 cooldown 条目写回 ok（惰性自愈的落盘），返回是否改过。 */
async function healExpiredCooldowns(entries: DeviceEntry[]): Promise<boolean> {
  const now = rand.now()
  let changed = false
  for (const e of entries) {
    if (e.health === 'cooldown' && !isExpiredEntry(e) && (e.cooldown_until == null || e.cooldown_until <= now)) {
      e.health = 'ok'
      delete e.cooldown_until
      delete e.cooldown_at
      changed = true
    }
  }
  if (changed) await writePool(entries)
  return changed
}

/**
 * 标记一套设备被 403「设备环境异常」拉黑：池里对应 uuid 的条目置 cooldown（now+3h）。
 * 当前账号正在用这套材料时，凭证的 device.health 同步更新（client.ts 的 hook 调用）。
 * 池里没有这套设备（如 guest 生成的随机 uuid）时不动池，只更新凭证。
 */
export async function markDeviceCooldown(uuid: string, ctx: { credential: { device: Record<string, unknown> }; log?: { info(msg: string): void } }): Promise<void> {
  const now = rand.now()
  const entries = await readPool()
  const hit = entries.find((e) => e.device.uuid === uuid && !isExpiredEntry(e))
  if (hit) {
    hit.health = 'cooldown'
    hit.cooldown_at = now
    hit.cooldown_until = now + DEVICE_COOLDOWN_MS
    await writePool(entries)
  }
  const device = ctx.credential.device
  if (device?.uuid === uuid) {
    device.health = 'cooldown'
    device.cooldown_until = now + DEVICE_COOLDOWN_MS
  }
  ctx.log?.info?.(`设备 ${uuid} 被 403「设备环境异常」拉黑，冷却 ${Math.round(DEVICE_COOLDOWN_MS / 60000)} 分钟（池${hit ? '已' : '无此套，未'}标记）`)
}

/** 池内容列表（auth pool）：读时惰性判断健康，过点的 cooldown 顺手落盘回 ok。 */
export async function readPoolRows(currentUuid: string): Promise<DevicePoolRow[]> {
  const entries = await readPool()
  await healExpiredCooldowns(entries)
  return entries.map((e) => ({
    // uuid 只给前 8 位（设备身份不出全量）；expired 缺 uuid 时明确标出
    uuid: typeof e.device.uuid === 'string' && e.device.uuid ? `${e.device.uuid.slice(0, 8)}…` : '(uuid 缺失)',
    health: entryHealth(e),
    cooldown_remaining: cooldownRemaining(e),
    saved_at: e.saved_at,
    current: currentUuid !== '' && String(e.device.uuid) === currentUuid,
  }))
}

/** auth pool 命令入口：池内每套设备的健康概览（无参数）。 */
export async function authPool(ctx: HandlerContext): Promise<DevicePoolRow[]> {
  const currentUuid = typeof ctx.credential.device?.uuid === 'string' ? (ctx.credential.device.uuid as string) : ''
  return readPoolRows(currentUuid)
}

async function readPool(): Promise<DeviceEntry[]> {
  const text = await readTextIfExists(DEVICE_POOL_FILE())
  if (text) {
    try {
      const parsed = JSON.parse(text) as { devices?: DeviceEntry[] }
      // device 不是对象的坏条目丢弃；uuid/sz_sk 缺失的保留（健康判定为 expired，池可见）
      return Array.isArray(parsed.devices) ? parsed.devices.filter((e) => e.device && typeof e.device === 'object') : []
    } catch {
      // 池文件损坏视为空，不阻塞轮换/回填
    }
  }
  // 兼容：旧单份文件迁入池
  const old = await readTextIfExists(DEVICE_STORE_FILE())
  if (!old) return []
  try {
    const parsed = JSON.parse(old) as { device?: Record<string, unknown>; saved_at?: string }
    return parsed.device && typeof parsed.device === 'object' ? [{ saved_at: parsed.saved_at ?? isoNow(), device: parsed.device }] : []
  } catch {
    return []
  }
}

async function writePool(entries: DeviceEntry[]): Promise<void> {
  await writeFileAtomic(DEVICE_POOL_FILE(), JSON.stringify({ devices: entries }, null, 2) + '\n')
}

/** 池里存的是签名材料；批量铸造的游客 JWT 不落池（登录态只在凭证里，池是设备库）。 */
const poolMaterial = (device: Record<string, unknown>): Record<string, unknown> => {
  const { auth_token: _auth, duloginToken: _du, ...material } = device
  return material
}

/** 入池：按 uuid 去重（同 uuid 更新材料并提到最新，健康状态沿用旧记录），保持入池顺序。 */
export async function stashDevice(device: Record<string, unknown>): Promise<void> {
  if (!hasUuidSk(device)) return
  const entries = await readPool()
  const old = entries.find((e) => e.device.uuid === device.uuid)
  const health: Pick<DeviceEntry, 'health' | 'cooldown_until' | 'cooldown_at'> | undefined = old
    ? { health: old.health, cooldown_until: old.cooldown_until, cooldown_at: old.cooldown_at }
    : undefined
  const rest = entries.filter((e) => e !== old && e.device.uuid !== device.uuid)
  rest.push({ saved_at: isoNow(), device: poolMaterial(device), ...health })
  await writePool(rest)
}

/** 池里最新的、材料完整的一套（auth login 缺材料回填用；expired 不参与回填）。 */
async function loadDeviceStash(): Promise<Record<string, unknown> | null> {
  const entries = await readPool()
  return [...entries].reverse().find((e) => !isExpiredEntry(e))?.device ?? null
}

/** core `auth logout` 删除凭证前的 dewu 钩子：设备材料入本机库（JWT 无状态，无需服务端登出）。 */
export async function logoutDeviceStash(ctx: HandlerContext): Promise<void> {
  try {
    await stashDevice((ctx.credential.device ?? {}) as Record<string, unknown>)
  } catch {
    // 登出不因材料保存失败而失败
  }
}

/**
 * 得物的登录态有两个来源：短信验证码（authLogin，只有 token）和设备一次导出的会话材料（session-live.json）：
 * JWT（X-Auth-Token）/ sz_sk（92 串）/ uuid / ltk 会话材料（a16）/ dhw 每会话材料（ks/blk128/tbl16）。
 * 上游：DewuApis/dewu_utils/session.py（材料清单与级别，见其 docstring）。
 *
 * JWT exp ≈ 1 年，不需要刷新流程；游客注册协议（users/getVisitorUserId）设备依赖，不做。
 *
 * 风控红线：session-live.json 里可能还有 sks/skc/skt/adi/stoken（ltoken/stoken_header）——
 * 这些是一次性风控头，**丢弃不存、请求不发送**。2026-12-05 无设备实测：身份 / 商品等
 * identity 族接口服务端根本不校验该族（逐接口二分见 UPSTREAM「2026-12-05 第四批」），
 * 不发即 200，也没有跨会话复用触发 460 的问题；丢弃只防误用。
 */

/** 得物会话材料文件（session-live.json）→ 凭证。落盘走 finishLogin（AGENTS 5.3）。 */
export async function authImport(ctx: HandlerContext): Promise<Account> {
  const file = String(ctx.args.file ?? '')
  const text = await readFile(file, 'utf8').catch(() => {
    throw new CatbusError('USAGE', `读取文件失败：${file}`, { hint: 'catbus dewu auth import <session-live.json>' })
  })
  let data: Record<string, unknown>
  try {
    data = JSON.parse(text)
  } catch {
    throw new CatbusError('USAGE', `${file} 不是 JSON`, { hint: '得物的会话材料文件是设备一次导出的 session-live.json' })
  }
  return importIdentity(ctx, data, file)
}

/**
 * 会话材料 → 凭证（auth import 与 auth mint 共用）。
 * 同一设备：合并，文件没给的材料保留原值；JWT 没有/游客/过期时不覆盖现有登录。
 */
async function importIdentity(ctx: HandlerContext, data: Record<string, unknown>, source: string): Promise<Account> {
  const uuid = typeof data.uuid === 'string' ? data.uuid : ''
  if (!/^[0-9a-f]{16}$/.test(uuid)) {
    throw new CatbusError('USAGE', `${source} 里没有 uuid（16hex 设备 id），不是得物的会话材料`, { hint: null })
  }
  const dropped = ['sks', 'skc', 'skt', 'adi', 'stoken', 'ltoken_header', 'stoken_header'].filter((k) => data[k])
  if (dropped.length) {
    ctx.log.warn(`忽略风控头材料（${dropped.join('、')}）：活会话绑定，跨会话复用会触发 460，得物适配器不发送这些头`)
  }
  // 同一设备：合并，文件没给的材料保留原值
  const old = ctx.credential.device
  const same = old.uuid === uuid
  const kept = (k: string) => (same ? old[k] : undefined)
  const fileToken = bareToken(data.auth_token)
  const oldTokens = ctx.credential.scopes.main?.tokens ?? {}
  const oldToken = bareToken(oldTokens.auth_token)
  if (!same && loginValid(oldToken) && !loginValid(fileToken)) {
    throw new CatbusError('USAGE', '材料与当前账号的设备 uuid 不同，文件里也没有有效的登录 JWT：导入会丢掉现有登录', {
      hint: '导入到另一个账号：catbus dewu auth import -a <账号> <session-live.json>，再用 catbus dewu auth login -a <账号> --phone <手机号> 登录',
    })
  }
  // 文件里的 JWT 没有、是游客的或已过期时，不覆盖现有登录
  const keepToken = same && oldToken !== '' && (!fileToken || (loginValid(oldToken) && !loginValid(fileToken)))
  const credential = freshCredential(ctx, keepToken ? ctx.credential.method : 'import')
  // dhw 材料是同一次会话的一组，整组取自一处
  const dhwSource = data.ks_hex || !same ? data : old
  credential.device = {
    uuid,
    model: data.model || kept('model'),
    sk: data.sk || kept('sk') || '',
    a16: data.a16 || kept('a16') || '',
    ltk_uuid: data.ltk_uuid || kept('ltk_uuid') || '',
    ks_hex: dhwSource.ks_hex ?? '',
    blk128_hex: dhwSource.blk128_hex ?? '',
    tbl16_hex: dhwSource.tbl16_hex ?? '',
    q_hex: typeof dhwSource.q_hex === 'string' && dhwSource.q_hex ? dhwSource.q_hex : 'dfe1f4b0fb942c37',
    ins_after: Array.isArray(dhwSource.ins_after) ? dhwSource.ins_after : undefined,
    p1: dhwSource.p1 ?? 0,
    p2: dhwSource.p2 ?? 0,
    ipvx: data.ipvx || kept('ipvx') || '',
    shumeiid: data.shumeiid || kept('shumeiid') || '',
  }
  const tokens = credential.scopes.main!.tokens
  if (keepToken) {
    Object.assign(tokens, oldTokens, { auth_token: oldToken })
  } else {
    if (fileToken) tokens.auth_token = fileToken
    if (typeof data.duloginToken === 'string') tokens.duloginToken = data.duloginToken
  }
  const payload = tokens.auth_token ? jwtPayload(String(tokens.auth_token)) : null
  if (payload && payload.exp && payload.exp * 1000 < Date.now()) {
    ctx.log.warn(`JWT 已过期（exp ${payload.exp}），导入的材料只有签名材料可用`)
  }
  // 设备材料是机器层面的:顺手入本机设备库,登出后的重登就不用再 import
  await stashDevice(credential.device)
  return finishLogin(ctx, credential, jwtUser(payload, uuid))
}

/** 铸造产物 identity → session-live 形态（importIdentity 的输入）。 */
export function mintedToSession(minted: Record<string, unknown>): Record<string, unknown> {
  const jwt = typeof minted.jwt === 'string' ? minted.jwt.replace(/^Bearer /, '') : ''
  const uuid = typeof minted.spoofed_uuid === 'string' && minted.spoofed_uuid ? minted.spoofed_uuid : minted.iaid
  return {
    uuid,
    // 铸造跑在模拟器的 device_faker 模板上，模型与该模板一致（N64=md5(model+ts) 用到）
    model: typeof minted.model === 'string' && minted.model ? minted.model : 'M610BD',
    sk: minted.sk ?? '',
    auth_token: jwt,
    duloginToken: '',
    // 会话级材料：完整铸造时同一次 mint 采自活会话，缺失时对应头跳过
    a16: typeof minted.a16 === 'string' ? minted.a16 : '',
    ltk_uuid: typeof minted.ltk_uuid === 'string' ? minted.ltk_uuid : '',
    ks_hex: minted.ks_hex ?? '',
    blk128_hex: minted.blk128_hex ?? '',
    tbl16_hex: minted.tbl16_hex ?? '',
    q_hex: typeof minted.q_hex === 'string' && minted.q_hex ? minted.q_hex : undefined,
    ins_after: Array.isArray(minted.ins_after) ? (minted.ins_after as number[]) : undefined,
    p1: typeof minted.p1 === 'number' ? minted.p1 : 0,
    p2: typeof minted.p2 === 'number' ? minted.p2 : 0,
    shumeiid: typeof minted.shumeiid === 'string' ? minted.shumeiid : '',
  }
}

/**
 * 铸造设备（短信登录的前置材料）：调本机铸造工厂（模拟器 + frida 伪造 per-app android_id →
 * 服务端按上送 uuid 注册 → sz_sk 加密通道下发）拿全新身份（uuid/sz_sk/游客 JWT），再走
 * importIdentity 落凭证。依赖：python3 + frida、运行中的 Android 模拟器（已装得物 App、
 * 起了 frida-server）和铸造脚本——不在 catbus 包里，是 AGENTS 第 1、2 节登记的例外，CI 不可用。
 *
 * `--count N`（默认 1）批量铸造：循环单套铸造 N 次（每次间隔 ≥1.2 秒，风控红线），全部入池。
 * count > 1 时只入池、不动当前账号的设备与登录态（批量是攒池子，换设备走 auth rotate）；
 * count = 1（缺省）行为不变：铸造产物落到当前账号。带 uuid 参数时只允许 count = 1
 * （同 uuid 重铸是确定性的，批量没有意义）。
 */
export async function authMint(ctx: HandlerContext): Promise<Account | { minted: number; uuids: string[] }> {
  // 参数校验先于其它检查（AGENTS 6.1）：uuid 格式不对时报错，不静默换随机值
  const uuidArg = typeof ctx.args.uuid === 'string' ? ctx.args.uuid : ''
  if (uuidArg && !/^[0-9a-f]{16}$/.test(uuidArg)) {
    throw new CatbusError('USAGE', `设备 uuid 格式不对：${uuidArg}`, {
      hint: 'uuid 是 16 位小写十六进制（如 0123456789abcdef）；不给时自动生成',
    })
  }
  const rawCount = ctx.options.count
  const batch = rawCount != null
  const count = rawCount == null ? 1 : Math.floor(Number(rawCount))
  if (!Number.isFinite(count) || count < 1 || count > 20) {
    throw new CatbusError('USAGE', `--count 取 1–20（给了 ${String(rawCount)}）`, {
      hint: 'catbus dewu auth mint --count 3：铸造 3 套设备全部入池',
    })
  }
  if (uuidArg && count > 1) {
    throw new CatbusError('USAGE', '--count 不能与 uuid 参数一起用（同 uuid 重铸是确定性的，批量没有意义）', {
      hint: '批量铸造时 uuid 自动生成；要用某一台时 catbus dewu auth rotate 或带该 uuid 单独 mint',
    })
  }
  const script = typeof ctx.options.script === 'string' && ctx.options.script ? ctx.options.script : process.env.CATBUS_DEWU_MINT || ''
  if (!script) {
    throw new CatbusError('USAGE', '没有指定铸造脚本', {
      hint: 'catbus dewu auth mint --script <铸造脚本路径>，或设置环境变量 CATBUS_DEWU_MINT；需要 python3、frida 和运行中的模拟器',
    })
  }
  if (!existsSync(script)) {
    throw new CatbusError('USAGE', `铸造脚本不存在：${script}`, {
      hint: '检查 --script 或环境变量 CATBUS_DEWU_MINT 的路径',
    })
  }
  // 单套铸造（子进程 → 解析产物 → mintedToSession）
  const mintOnce = async (): Promise<Record<string, unknown>> => {
    const uuid = uuidArg || rand.hex(8)
    const prefix = `catbus-${rand.hex(4)}`
    let stdout: string
    try {
      stdout = await sys.python3([script, uuid, prefix], { timeout: 300_000, maxBuffer: 16 * 1024 * 1024 })
    } catch (e) {
      throw new CatbusError('UPSTREAM', `铸造失败：${(e as Error).message.slice(0, 300)}`, {
        hint: '铸造需要运行中的模拟器和 frida-server；先手动跑 python3 <脚本> <uuid> <前缀> 看报错',
      })
    }
    const saved = /"\[saved\]"?\s*(\S+\.json)/.exec(stdout)?.[1] ?? /\[saved\]\s*(\S+\.json)/.exec(stdout)?.[1] ?? ''
    if (!saved) throw new CatbusError('UPSTREAM', '铸造脚本没有输出产物路径', { detail: { stdout: stdout.slice(-400) } })
    const raw = JSON.parse(await readFile(saved, 'utf8')) as { identity?: Record<string, unknown> }
    const data = mintedToSession(raw.identity ?? {})
    if (!data.sk || !data.auth_token) {
      throw new CatbusError('UPSTREAM', '铸造产物缺 sz_sk 或 JWT（模拟器冷启动可能没完成注册）', {
        hint: '重试一次；反复失败时直接跑铸造脚本看事件流（events 字段）',
        detail: { saved },
      })
    }
    ctx.log.info(`铸造完成：uuid=${String(data.uuid)}，userId=${String((raw.identity?.jwt_payload as { userId?: unknown })?.userId ?? '?')}`)
    return data
  }
  // 缺省（没给 --count）：单套铸造落当前账号，行为不变
  if (!batch) return importIdentity(ctx, await mintOnce(), script)
  // 批量（显式给了 --count，含 1）：全部入池，不动当前账号（攒池子，换设备走 auth rotate）
  const uuids: string[] = []
  try {
    for (let i = 0; i < count; i++) {
      if (i > 0) await rand.sleep(1200, ctx.signal) // 连发间隔 ≥1.2 秒是风控红线
      const data = await mintOnce()
      await stashDevice(data)
      uuids.push(String(data.uuid))
      ctx.log.info(`已入池 ${uuids.length}/${count}`)
    }
  } catch (e) {
    // 中途失败：已成功的套件留在池里（下次断点续铸不用重来），错误里带上进度
    if (uuids.length > 0 && e instanceof CatbusError) {
      throw new CatbusError(e.code, `${e.message}（已入池 ${uuids.length}/${count} 套）`, { hint: e.hint, detail: { ...(e.detail as object), minted: uuids.length, uuids } })
    }
    throw e
  }
  return { minted: uuids.length, uuids }
}

/**
 * 轮换设备（auth rotate，**纯 Node**，2026-12-06 主人指令：不依赖模拟器）：从本机设备池
 * 挑一套**不是当前 uuid** 的已注册材料，整份替换当前账号的设备材料，登录态清空。
 * 语义根据（UPSTREAM「sz_sk 下发通道」节 + 12-06 发码判据）：
 * - 服务端按「SK 头反查注册表 ↔ canonical uuid」校验，注册对 (uuid, sz_sk) 是服务端状态；
 * - 纯 Node 造不出新注册对：bootstrap 重放只能取回同一 ifaid 的同一 SK（确定性映射），
 *   改载荷 ifaid 破坏 bssm 完整性（SK 变 + stoken 空）；封印算法在 GameVMP VM 内未闭合；
 * - 所以「轮换」的来源只能是已注册材料集合：本机设备池（auth import / auth mint 自动入池，
 *   每 import 一台设备的材料池里就多一套）。
 * 择优（2026-12-07 起）：health 为 ok 的才参与挑选——cooldown 中的设备（403「设备环境
 * 异常」拉黑，静置 ~3 小时自愈）与 expired（缺 uuid/sz_sk）都跳过；可用的全部冷却时报
 * USAGE，带最早的冷却剩余时间。池里没有其他选择时报 USAGE，提示先 auth import（或
 * auth mint）其他设备的材料。轮换后：send_uuid 清掉（所选材料注册态自洽），重新 auth login 短信登录。
 */
export async function authRotate(ctx: HandlerContext): Promise<Account> {
  const oldDevice = (ctx.credential.device ?? {}) as Record<string, unknown>
  const entries = await readPool()
  await healExpiredCooldowns(entries)
  // 挑一套 ≠ 当前 uuid 且健康的：最新优先（轮换希望换到没被风控用过的）
  const picked = [...entries].reverse().find((e) => e.device.uuid !== oldDevice.uuid && entryHealth(e) === 'ok')
  if (!picked) {
    // 全部在冷却中：报冷却剩余时间；其余情况提示入池
    const others = entries.filter((e) => e.device.uuid !== oldDevice.uuid)
    const cooling = others.filter((e) => entryHealth(e) === 'cooldown')
    if (cooling.length) {
      const soonest = Math.min(...cooling.map((e) => cooldownRemaining(e)))
      throw new CatbusError('USAGE', `设备池里其他 ${cooling.length} 套设备都在 403「设备环境异常」冷却中（最早 ${fmtRemaining(soonest)} 后自愈）`, {
        hint: '等冷却结束再 rotate（catbus dewu auth pool 看各设备状态），或铸造新设备入池：catbus dewu auth mint --count <N>',
      })
    }
    throw new CatbusError('USAGE', `设备池里没有可轮换的材料（池里 ${entries.length} 套${entries.length ? '，uuid 都与当前相同' : ''}）`, {
      hint: '轮换需要另一套已注册的设备材料：catbus dewu auth import <另一台设备的 session-live.json>（或 auth mint 铸造）入池后再 rotate。纯 Node 造不出新的注册态（sz_sk 下发封印未闭合），池是唯一来源',
    })
  }
  const data = mintedToSession({
    spoofed_uuid: String(picked.device.uuid),
    sk: String(picked.device.sk),
    jwt: '',
    model: typeof picked.device.model === 'string' ? picked.device.model : '',
    a16: typeof picked.device.a16 === 'string' ? picked.device.a16 : '',
    ltk_uuid: typeof picked.device.ltk_uuid === 'string' ? picked.device.ltk_uuid : '',
    ks_hex: typeof picked.device.ks_hex === 'string' ? picked.device.ks_hex : '',
    blk128_hex: typeof picked.device.blk128_hex === 'string' ? picked.device.blk128_hex : '',
    tbl16_hex: typeof picked.device.tbl16_hex === 'string' ? picked.device.tbl16_hex : '',
    shumeiid: typeof picked.device.shumeiid === 'string' ? picked.device.shumeiid : '',
  })
  // 全新设备 + 清登录态（2026-12-06 主人定案）：只保留所选设备的签名材料；JWT/duloginToken 全清
  const credential = freshCredential(ctx, 'import')
  credential.device = {
    uuid: String(data.uuid),
    model: typeof data.model === 'string' && data.model ? data.model : undefined,
    sk: String(data.sk),
    a16: typeof data.a16 === 'string' ? data.a16 : '',
    ltk_uuid: typeof data.ltk_uuid === 'string' ? data.ltk_uuid : '',
    ks_hex: typeof data.ks_hex === 'string' ? data.ks_hex : '',
    blk128_hex: typeof data.blk128_hex === 'string' ? data.blk128_hex : '',
    tbl16_hex: typeof data.tbl16_hex === 'string' ? data.tbl16_hex : '',
    q_hex: typeof data.q_hex === 'string' && data.q_hex ? data.q_hex : 'dfe1f4b0fb942c37',
    ins_after: Array.isArray(data.ins_after) ? (data.ins_after as number[]) : undefined,
    p1: typeof data.p1 === 'number' ? data.p1 : 0,
    p2: typeof data.p2 === 'number' ? data.p2 : 0,
    shumeiid: typeof data.shumeiid === 'string' ? data.shumeiid : '',
  }
  // send_uuid 清掉：所选材料注册态自洽（SK 就是按这个 uuid 注册的）
  ctx.log.info(
    `设备已轮换（池 ${entries.length} 套）：uuid ${String(oldDevice.uuid ?? '?')} → ${String(data.uuid)}；登录态已清，重新 catbus dewu auth login --phone <手机号> 登录`,
  )
  await stashDevice(credential.device)
  return finishLogin(ctx, credential, jwtUser(null, data.uuid))
}

/** JWT 对应的用户；没有 userId 时用设备 uuid。 */
function jwtUser(payload: ReturnType<typeof jwtPayload>, uuid: unknown) {  return {
    id: payload?.userId != null ? String(payload.userId) : String(uuid ?? ''),
    name: typeof payload?.userName === 'string' && payload.userName ? payload.userName : null,
    url: null,
    avatar: null,
  }
}

/** 是登录用户（不是游客）的、没过期的 JWT。 */
function loginValid(token: string): boolean {
  const payload = token ? jwtPayload(token) : null
  return payload != null && !payload.isGuest && (payload.exp == null || payload.exp * 1000 >= Date.now())
}

/** JWT 的 payload 段（base64url JSON）；解不开时为 null。 */
export function jwtPayload(token: string): { exp?: number; userId?: number | string; iss?: string; isGuest?: boolean; uuid?: string; userName?: string } | null {
  const part = token.split('.')[1]
  if (!part) return null
  try {
    return jsonLoads(Buffer.from(part, 'base64url').toString('utf8'))
  } catch {
    return null
  }
}

/**
 * 短信验证码登录（unionLogin，签名已闭合；上游 DewuApis/apis/dewu_apis.py 的 send_captcha + union_login）：
 * 发码（485 滑块由 DewuClient.send 的自动兜底接管）→ 输码 → 提交 → 登录态从响应取：
 * JWT 在响应头 X-Auth-Token，duloginToken 在 data.loginToken。设备材料整份沿用当前凭证；
 * 非 TTY 分两步，游客的 uuid 不落 guest.json，所以随中间态保存，保证两步用同一设备。
 * 前置：当前凭证要有设备签名材料（uuid + sz_sk，auth import 导入）——服务端校验二者绑定，
 * 裸游客（随机 uuid、无 sz_sk）过不了签名层（401 签名认证失败，见下方前置校验注释）。
 * ltk/dhw 会话材料（a16/ks/…）登录拿不到；缺失时对应头自动跳过。
 */
export async function authLogin(ctx: HandlerContext): Promise<Account | SmsIntermediate> {
  // 在副本上登录：失败时不改动当前凭证
  const credential = freshCredential(ctx, 'sms')
  credential.device = structuredClone(ctx.credential.device)
  credential.scopes = structuredClone(ctx.credential.scopes)
  const device = credential.device
  const hasMaterial = Boolean(device.a16 || device.ks_hex)
  // 签名层前置校验（2026-11-30 线上实验定案）：服务端要求「注册过的 uuid + 与之绑定的
  // sz_sk」对——随机 uuid + 真实 sz_sk 也 401「签名认证失败」（uuid↔sk 绑定，5/5 稳定复现），
  // 而注册过的 uuid + sz_sk 稳定过签名层（→485 风控层）。这对材料只能从设备一次导出（auth import）。
  // 2026-12-06 精化：绑定校验发生在发码的 canonical（newSign 的 uuid 字段）↔ SK 注册态，
  // 不是别的头。凭证可带 device.send_uuid（SK 的注册 uuid，SK 借自其他设备时用），
  // 发码 canonical 用它，会话材料照旧本账号 uuid（2026-12-06 expb 矩阵 + 200 终验）。
  const sendUuid = typeof device.send_uuid === 'string' && device.send_uuid ? device.send_uuid : undefined
  if (!device.uuid || !device.sk) {
    // 登出清掉了账号凭证:从本机设备库回填(设备身份不随登出消失)
    const stashed = await loadDeviceStash()
    if (stashed) {
      for (const [k, v] of Object.entries(stashed)) {
        if (device[k] === undefined || device[k] === '' || device[k] == null) device[k] = v
      }
      if (device.uuid && device.sk) ctx.log.info(`账号没有设备材料,已从本机设备库回填（uuid ${device.uuid}）`)
    }
  }
  if (!device.uuid || !device.sk) {
    throw new CatbusError('USAGE', '短信登录需要设备签名材料（uuid + sz_sk，服务端校验二者绑定）', {
      hint: '先 catbus dewu auth import <session-live.json>（设备一次导出，含 uuid/sz_sk），或 catbus dewu auth mint 铸造全新身份',
    })
  }
  return smsLogin<{ phone: string; uuid: string }>(ctx, {
    send: async (input) => {
      const phone = input.trim()
      if (!/^1\d{10}$/.test(phone)) {
        throw new CatbusError('USAGE', `手机号格式不对：${phone}`, { hint: 'catbus dewu auth login --phone <手机号>（11 位大陆手机号）' })
      }
      const client = new DewuClient({ ...ctx, credential })
      await sendCaptcha(client, { mobile: phone, signUuid: sendUuid })
      return { phone, uuid: client.session.uuid }
    },
    verify: async (state, input) => {
      const code = input.trim()
      if (!/^\d{4,8}$/.test(code)) {
        throw new CatbusError('USAGE', `验证码格式不对：${code}`, { hint: '输入短信里的数字验证码后重试' })
      }
      if (hasMaterial && device.uuid !== state.uuid) {
        throw new CatbusError('USAGE', '发码之后账号的设备材料换过了，验证码不能在另一个设备上使用', { hint: '重新执行 catbus dewu auth login --phone <手机号>' })
      }
      device.uuid = state.uuid
      const client = new DewuClient({ ...ctx, credential })
      const resp = await unionLogin(client, code, '', state.phone)
      const jwt = bareToken(client.lastRes?.headers.get('x-auth-token'))
      const payload = jwt ? jwtPayload(jwt) : null
      if (!payload || payload.isGuest) {
        throw new CatbusError('UPSTREAM', `验证码登录没有返回登录 JWT（code=${resp?.code ?? '?'}，msg=${resp?.msg ?? resp?.message ?? '?'}）`, {
          hint: '检查验证码是否正确；反复失败时改走 auth import',
          detail: { code: resp?.code ?? null },
        })
      }
      if (payload.uuid && payload.uuid !== device.uuid) {
        // 签名材料与 uuid 绑定，有材料时不能只换 uuid
        if (hasMaterial) ctx.log.warn('JWT 里的设备 uuid 与签名材料的不同，保留签名材料的 uuid')
        else device.uuid = payload.uuid
      }
      const tokens = credential.scopes.main!.tokens
      tokens.auth_token = jwt
      tokens.duloginToken = unionLoginToken(resp)
      return finishLogin(ctx, credential, jwtUser(payload, device.uuid))
    },
  })
}

/**
 * unionLogin 响应里的 duloginToken：响应体是 App 的 SocialModel（du_login/api/LoginApi.codeLogin），
 * 令牌在 data.loginInfo.loginToken；旧形态的 data.loginToken 作兜底。取不到时为 ''。
 */
export function unionLoginToken(resp: any): string {
  const data = resp?.data
  const v = data?.loginInfo?.loginToken ?? data?.loginToken
  return typeof v === 'string' ? v : ''
}

/**
 * 登录态状态。得物没有「当前用户」接口（上游 18 个方法里没有 me 类），
 * 这里只检查本地有没有 JWT、是否过期，不发在线请求（注册表 note 写明）。
 */
export function authStatus(ctx: HandlerContext): AuthStatus {
  const tokens = ctx.credential.scopes.main?.tokens ?? {}
  const token = typeof tokens.auth_token === 'string' ? tokens.auth_token : ''
  if (!token) return { logged_in: false, user: null, method: null, expires_at: null }
  const payload = jwtPayload(token)
  const exp = payload?.exp != null ? payload.exp * 1000 : null
  const expired = exp != null && exp < Date.now()
  return {
    logged_in: !expired,
    user: expired
      ? null
      : {
          id: payload?.userId != null ? String(payload.userId) : String(ctx.credential.device.uuid ?? ''),
          name: typeof payload?.userName === 'string' && payload.userName ? payload.userName : null,
          url: null,
          avatar: null,
        },
    method: ctx.credential.method,
    expires_at: exp != null ? isoNow(new Date(exp)) : null,
  }
}
