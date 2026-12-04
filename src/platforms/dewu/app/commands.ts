import { paged } from '../../../core/toolkit.js'
import { CatbusError } from '../../../core/errors.js'
import type { HandlerContext } from '../../../core/registry.js'
import type { Category, Comment, Item, User } from '../../../core/schemas.js'
import type { Page } from '../../../core/registry.js'
import { DewuClient } from './client.js'
import * as api from './api.js'
import { bridgeIdentityRequest } from './bridge.js'
import {
  feedEntries,
  goodsDetailItem,
  goodsItem,
  otherUserFromProfileVisit,
  postDetailItem,
  postSearchEntries,
  postSearchItem,
  replyPageInfo,
  replyToComment,
  searchEntries,
  searchGoodsItem,
  searchPageInfo,
  userFromIndex,
} from './normalize.js'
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

// ------------------------------------------------------------ 参数归一化

const NUMERIC_RE = /^\d+$/

/** 商品 id：纯数字，或商品页 URL 里的 productId / spuId。 */
export function parseGoodsId(arg: string): string | null {
  const s = arg.trim()
  if (!s) return null
  if (NUMERIC_RE.test(s)) return s
  try {
    const u = new URL(s)
    if (!/(^|\.)dewu\.com$/.test(u.hostname) && !/(^|\.)poizon\.com$/.test(u.hostname)) return null
    const q = u.searchParams.get('productId') ?? u.searchParams.get('spuId')
    if (q && NUMERIC_RE.test(q)) return q
    const m = /(?:^|\/)(\d+)(?:\/?$|\?)/.exec(u.pathname)
    return m?.[1] ?? null
  } catch {
    return null
  }
}

/** 帖子 id：纯数字（contentId），或帖子页 URL（www.dewu.com/trend/<id> / contentId= 参数）。 */
export function parsePostId(arg: string): string | null {
  const s = arg.trim()
  if (!s) return null
  if (NUMERIC_RE.test(s)) return s
  try {
    const u = new URL(s)
    if (!/(^|\.)dewu\.com$/.test(u.hostname) && !/(^|\.)poizon\.com$/.test(u.hostname)) return null
    const q = u.searchParams.get('contentId')
    if (q && NUMERIC_RE.test(q)) return q
    const m = /\/trend\/(\d+)/.exec(u.pathname) ?? /(?:^|\/)(\d+)(?:\/?$|\?)/.exec(u.pathname)
    return m?.[1] ?? null
  } catch {
    return null
  }
}

/** 用户 id：纯数字（userId），或用户主页 URL 里的 userId 参数 / 数字段。 */
export function parseUserId(arg: string): string | null {
  const s = arg.trim()
  if (!s) return null
  if (NUMERIC_RE.test(s)) return s
  try {
    const u = new URL(s)
    if (!/(^|\.)dewu\.com$/.test(u.hostname) && !/(^|\.)poizon\.com$/.test(u.hostname)) return null
    const q = u.searchParams.get('userId')
    if (q && NUMERIC_RE.test(q)) return q
    const m = /(?:^|\/)(\d+)(?:\/?$|\?)/.exec(u.pathname)
    return m?.[1] ?? null
  } catch {
    return null
  }
}

// ------------------------------------------------------------ 商品搜索 / 详情（风控接口，走本机签名桥）

/**
 * 商品搜索（POST /api/v1/app/search/entry/search/list，App wire 2026-12-04）。
 * 服务端对它强校验超出纯算签名（纯 Node 必 460），走本机签名桥代发（AGENTS 5.12）。
 * 游标：请求 page 从 0 起，响应 page 从 1 起 —— cursor 里存 {p,l}（下一次的 page 与 lastId）。
 */
export async function itemSearch(ctx: HandlerContext): Promise<{ data: Item[]; page: Page }> {
  const kw = String(ctx.args.keyword ?? '').trim()
  if (!kw) throw new CatbusError('USAGE', '缺少搜索关键词', { hint: 'catbus dewu item search <关键词>' })
  const limit = typeof ctx.options.limit === 'number' ? ctx.options.limit : PAGE_DEFAULT
  // 游标：第一页 {p:0,l:''}；之后用上一页响应的 page（1 起）与 lastId
  let page = 0
  let lastId = ''
  if (ctx.cursor) {
    try {
      const c = JSON.parse(ctx.cursor) as { p?: unknown; l?: unknown }
      if (typeof c.p === 'number' && typeof c.l === 'string') {
        page = c.p
        lastId = c.l
      }
    } catch {
      throw new CatbusError('USAGE', 'cursor 不合法（用上一条命令 page.cursor 的原值）', { hint: '去掉 --cursor 重新开始' })
    }
  }
  const body: Record<string, unknown> = {
    title: kw,
    scene: 'trans_product',
    sortType: 0,
    sortMode: 1,
    showHot: 1,
    limit,
    page,
    lastId,
    abTest: [],
    extInfo: { big_search_key_word_type: '', searchSource: '' },
    currentActionType: '',
    immersiveMode: 0,
    transParams: '',
    sourcePage: '',
    suggestRequestId: '',
    initFilter: {},
  }
  // 排序：综合(0)、价格升/降(2 + sortMode)。销量/新品等其余 sortType 语义未实测，不暴露。
  const sort = ctx.options.sort as string | undefined
  if (sort === 'price_asc') {
    body['sortType'] = 2
    body['sortMode'] = 0
  } else if (sort === 'price_desc') {
    body['sortType'] = 2
    body['sortMode'] = 1
  }
  // 筛选（filterData：面板 key → "值1,值2"）
  const filterData: Record<string, string> = {}
  const brand = typeof ctx.options.brand === 'string' ? ctx.options.brand.trim() : ''
  if (brand) {
    if (NUMERIC_RE.test(brand)) {
      filterData['brandId'] = brand
    } else {
      // 名称：查筛选面板（热门品牌随关键词变化）；查不到就报用法错误
      const screen = await bridgeScreen(ctx, kw)
      const hit = screen
        .flatMap((v) => (v.key === 'brandId' && Array.isArray(v.entries) ? v.entries : []))
        .find((e: Record<string, unknown>) => String(e.name ?? '').toLowerCase() === brand.toLowerCase())
      if (!hit) {
        throw new CatbusError('USAGE', `筛选面板里没有品牌「${brand}」`, {
          hint: 'catbus dewu item categories <关键词> 查可选品牌；品牌 id 用 --brand <id>',
        })
      }
      filterData['brandId'] = String(hit.value ?? hit.name)
    }
  }
  const size = typeof ctx.options.size === 'string' ? ctx.options.size.trim() : ''
  if (size) {
    if (!/^\d+(\.\d)?$/.test(size)) throw new CatbusError('USAGE', `尺码取值不合法：${size}`, { hint: '尺码是数字，如 42、36.5；可选值见 catbus dewu item categories <关键词>' })
    filterData['property'] = size
  }
  const min = ctx.options['price-min']
  const max = ctx.options['price-max']
  if (min != null || max != null) {
    const lo = min != null ? Number(min) : 0
    const hi = max != null ? Number(max) : null
    if (!Number.isFinite(lo) || lo < 0 || (hi != null && !Number.isFinite(hi)) || (hi != null && hi < lo)) {
      throw new CatbusError('USAGE', '价格区间不合法（元，--price-min ≤ --price-max）', {})
    }
    filterData['price'] = `${lo},${hi ?? ''}`
  }
  const service = typeof ctx.options.service === 'string' ? ctx.options.service.trim() : ''
  if (service) {
    if (!/^[a-z0-9_]+$/.test(service)) {
      throw new CatbusError('USAGE', `service 取值不合法：${service}`, { hint: '取值是平台服务代码，如 has_price（仅看有货）、free_return_d7（七天无理由）；见 catbus dewu item categories <关键词>' })
    }
    filterData['service'] = service
  }
  if (Object.keys(filterData).length) body['filterData'] = filterData
  const resp = await bridgeIdentityRequest(ctx, { path: '/api/v1/app/search/entry/search/list', body })
  const { nextCursor } = searchPageInfo(resp)
  const items = searchEntries(resp).map((e) => searchGoodsItem(e, e))
  const hasMore = nextCursor != null && items.length > 0
  return paged(items, nextCursor, hasMore)
}

/** 筛选面板（entry/search/screen）。品牌按名称筛选时查它；item categories 也用它。 */
async function bridgeScreen(ctx: HandlerContext, title: string): Promise<Record<string, unknown>[]> {
  const resp = await bridgeIdentityRequest(ctx, {
    path: '/api/v1/app/search/entry/search/screen',
    body: { title, scene: 'trans_product', initFilter: {} },
  })
  const views = resp?.data?.screenViews
  return Array.isArray(views) ? views : []
}

/** 筛选面板 → Category[]（id 是筛选取值，parent_id 是面板 key；发售后加进价格面板）。 */
export async function itemCategories(ctx: HandlerContext): Promise<Category[]> {
  const kw = String(ctx.args.keyword ?? '').trim()
  const views = await bridgeScreen(ctx, kw)
  const out: Category[] = []
  for (const v of views) {
    const key = typeof v.key === 'string' ? v.key : ''
    if (!key || !Array.isArray(v.entries)) continue
    // cpv 组（季节/主色/鞋帮…）的取值是平台内部属性 id，不复用为命令取值，跳过
    if (key === 'cpv') continue
    for (const e of v.entries as Record<string, unknown>[]) {
      const name = typeof e.name === 'string' && e.name ? e.name : typeof e.value === 'string' ? e.value : null
      if (!name) continue
      const value = typeof e.value === 'string' && e.value ? e.value : name
      // 价格面板的条目没有 value，用 lowest/highest 拼 "min,max"
      const id = key === 'price' && e.lowest != null ? `${Number(e.lowest)},${e.highest != null ? Number(e.highest) : ''}` : value
      out.push({ id, name, parent_id: key })
    }
  }
  return out
}

/** 商品详情（POST /api/v1/app/index/ice/flow/product/detailV5，风控接口走桥）。 */
export async function itemGet(ctx: HandlerContext): Promise<Item> {
  const id = parseGoodsId(String(ctx.args.item ?? ''))
  if (!id) {
    throw new CatbusError('USAGE', '参数不是商品 id 或商品页链接', {
      hint: '商品 id（如 105118456）或 https://www.dewu.com/router/goods/Index?productId=<id>；帖子详情用 catbus dewu post get',
    })
  }
  const r = await bridgeIdentityRequest(ctx, {
    path: '/api/v1/app/index/ice/flow/product/detailV5',
    body: { spuId: NUMERIC_RE.test(id) ? Number(id) : id },
  })
  return goodsDetailItem(r)
}

// ------------------------------------------------------------ 社区帖子（纯 Node，无风控）

/** 帖子详情（GET /sns-cnt-center/v1/content/trend-detail）。纯 Node 实测 200，不走桥。 */
export async function postGet(ctx: HandlerContext): Promise<Item> {
  const id = parsePostId(String(ctx.args.post ?? ''))
  if (!id) {
    throw new CatbusError('USAGE', '参数不是帖子 id 或帖子链接', {
      hint: '帖子 id（contentId）或 https://www.dewu.com/trend/<id>；商品详情用 catbus dewu item get',
    })
  }
  const client = new DewuClient(ctx)
  const r = await api.trendDetail(client, id)
  return postDetailItem(r)
}

/**
 * 社区内容搜索（POST /sns-rec/v1/search/content-list）。纯 Node 实测 200。
 * 实测翻页需要 App 会话态（lastId 传回服务端 900 参数不合法），只有第一页。
 */
export async function postSearch(ctx: HandlerContext): Promise<Item[]> {
  const kw = String(ctx.args.keyword ?? '').trim()
  if (!kw) throw new CatbusError('USAGE', '缺少搜索关键词', { hint: 'catbus dewu post search <关键词>' })
  const client = new DewuClient(ctx)
  const type = ctx.options.type as string | undefined
  const itemType = type === 'video' ? 1 : type === 'image' ? 3 : undefined
  const r = await api.contentSearch(client, kw, { itemType })
  return postSearchEntries(r).map((e) => postSearchItem(e, e))
}

/** 帖子评论（GET /sns-itr/v1/reply/content-reply-list）。游标：响应 data.lastId。 */
export async function commentList(ctx: HandlerContext): Promise<{ data: Comment[]; page: Page }> {
  const arg = String(ctx.args.item ?? '')
  const id = parsePostId(arg)
  if (!id) {
    throw new CatbusError('USAGE', '参数不是帖子 id 或帖子链接（得物的评论挂在帖子上）', {
      hint: 'catbus dewu comment list <帖子 id 或 https://www.dewu.com/trend/<id>>',
    })
  }
  const client = new DewuClient(ctx)
  const limit = typeof ctx.options.limit === 'number' ? ctx.options.limit : PAGE_DEFAULT
  const r = await api.contentReplyList(client, id, { limit, lastId: ctx.cursor ?? undefined })
  const data = r?.data ?? {}
  const list: unknown[] = Array.isArray(data.list) ? data.list : []
  const { nextCursor } = replyPageInfo(r)
  const comments = list.map((e) => replyToComment(e as Record<string, unknown>, id, e))
  const hasMore = nextCursor != null && comments.length > 0
  return paged(comments, nextCursor, hasMore)
}

/**
 * 用户资料（得物）。`me` 走桥代发 user-index（身份接口，AGENTS 5.12）；其他用户走
 * sns-user-biz profile-visit（纯 Node 实测 200，无风控）。
 */
export async function userGet(ctx: HandlerContext): Promise<User> {
  const who = String(ctx.args.user ?? 'me').trim()
  const token = typeof ctx.credential.scopes.main?.tokens?.auth_token === 'string' ? ctx.credential.scopes.main.tokens.auth_token : ''
  const selfId = (() => {
    const p = jwtPayload(token)
    return p?.userId != null ? String(p.userId) : ''
  })()
  if (who === 'me' || who === selfId) {
    const r = await bridgeIdentityRequest(ctx, { path: '/api/v1/app/biz-aggregate/me/user-index', body: {} })
    return userFromIndex((r?.data ?? {}) as Record<string, unknown>, selfId)
  }
  const id = parseUserId(who)
  if (!id) {
    throw new CatbusError('USAGE', '参数不是用户 id 或用户主页链接', {
      hint: '用户 id（userId）或 catbus dewu user get me',
    })
  }
  const client = new DewuClient(ctx)
  const r = await api.profileVisit(client, id)
  return otherUserFromProfileVisit(r, id)
}
