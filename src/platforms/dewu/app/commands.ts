import { paged } from '../../../core/toolkit.js'
import { CatbusError } from '../../../core/errors.js'
import type { HandlerContext } from '../../../core/registry.js'
import type { Item, User } from '../../../core/schemas.js'
import type { Page } from '../../../core/registry.js'
import { DewuClient } from './client.js'
import * as api from './api.js'
import { bridgeIdentityRequest } from './bridge.js'
import { feedEntries, goodsItem, userFromIndex } from './normalize.js'
import { authImport, authLogin, authMint, authStatus, jwtPayload } from './profile.js'

export { authImport, authLogin, authMint, authStatus }

/** 每页条数（--limit 缺省 20）；分页 cursor 是上一页的 lastId。 */
const PAGE_DEFAULT = 20

/**
 * 首页商品流（ice/shopping）。游标：第一页 lastId='1'（wire 默认），
 * 之后用响应里的 lastId（服务端 cursor）。
 */
export async function feedList(ctx: HandlerContext): Promise<{ data: Item[]; page: Page }> {
  const client = new DewuClient(ctx)
  const limit = typeof ctx.options.limit === 'number' ? ctx.options.limit : PAGE_DEFAULT
  const lastId = ctx.cursor ?? '1'
  const resp = await api.iceShopping(client, { limit, lastId })
  const { entries, nextId } = feedEntries(resp)
  const items = entries.map(goodsItem)
  const hasMore = nextId != null && nextId !== lastId && items.length > 0
  return paged(items, nextId, hasMore)
}

/**
 * 用户资料（biz-aggregate/me/user-index，登录态）。得物只闭合了「自己」：
 * `me` 或 JWT 里的 userId；别人的主页接口未拆，报 UNSUPPORTED。
 *
 * 身份接口要求活会话风控头族（sks/skc/skt/adi/stoken，native 现算、每请求变、绑活会话），
 * 纯 Node 发不出（必 460）——改由本机签名桥在模拟器 App 内代发（AGENTS 5.12，见 bridge.ts）。
 * 桥代发用 App 自身的登录态；这里仍按 catbus 凭证里的 JWT userId 拦住「查别人」。
 */
export async function userGet(ctx: HandlerContext): Promise<User> {
  const who = String(ctx.args.user ?? 'me').trim()
  const token = typeof ctx.credential.scopes.main?.tokens?.auth_token === 'string' ? ctx.credential.scopes.main.tokens.auth_token : ''
  const selfId = (() => {
    const p = jwtPayload(token)
    return p?.userId != null ? String(p.userId) : ''
  })()
  // 校验先于执行（AGENTS 4.3）：查别人直接 UNSUPPORTED，不碰桥
  if (who !== 'me' && who !== selfId) {
    throw new CatbusError('UNSUPPORTED', `得物目前只支持查自己的资料（me）：别人的主页接口未拆`, {
      hint: 'catbus dewu user get me',
    })
  }
  const r = await bridgeIdentityRequest(ctx, { path: '/api/v1/app/biz-aggregate/me/user-index', body: {} })
  return userFromIndex((r?.data ?? {}) as Record<string, unknown>, selfId)
}
