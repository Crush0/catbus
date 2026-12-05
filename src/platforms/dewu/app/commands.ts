import { idOrNull } from '../../../core/normalize.js'
import { paged } from '../../../core/toolkit.js'
import { CatbusError } from '../../../core/errors.js'
import type { HandlerContext } from '../../../core/registry.js'
import type { Category, Comment, Item, Keyword, User } from '../../../core/schemas.js'
import type { Page } from '../../../core/registry.js'
import { DewuClient } from './client.js'
import * as api from './api.js'
import { bridgeIdentityRequest } from './bridge.js'
import {
  feedEntries,
  feedListEntries,
  feedListPageInfo,
  goodsDetailItem,
  goodsItem,
  otherUserFromProfileVisit,
  postDetailItem,
  postSearchEntries,
  postSearchItem,
  rankKeywords,
  replyPageInfo,
  replyToComment,
  reviewToComment,
  searchEntries,
  searchGoodsItem,
  searchPageInfo,
  similarEntries,
  suggestionKeywords,
  footmarksEntries,
  footmarksItem,
  myReplyEntries,
  myReplyPageInfo,
  myReplyToComment,
  userFromIndex,
  userRelationEntries,
  userRelationItem,
  userPostItem,
  wantEntries,
  wantItem,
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

/** 当前账号的 userId（JWT 里解析）；未登录时为 ''。 */
export function selfUserId(ctx: HandlerContext): string {
  const token = typeof ctx.credential.scopes.main?.tokens?.auth_token === 'string' ? ctx.credential.scopes.main.tokens.auth_token : ''
  const p = jwtPayload(token)
  return p?.userId != null ? String(p.userId) : ''
}

/** 「省略参数 = 当前账号」的解析：me（或缺省）→ 当前 userId，未登录报 AUTH_REQUIRED。 */
function resolveSelfOrOther(ctx: HandlerContext, arg: unknown, resource: string): string | null {
  const who = String(arg ?? 'me').trim()
  if (who === 'me' || who === '') {
    const self = selfUserId(ctx)
    if (!self) {
      throw new CatbusError('AUTH_REQUIRED', `查看自己的${resource}需要先登录`, {
        hint: 'catbus dewu auth login（或 auth import）',
      })
    }
    return self
  }
  const id = parseUserId(who)
  if (!id) {
    throw new CatbusError('USAGE', '参数不是用户 id 或用户主页链接', {
      hint: '用户 id（userId）或用户主页链接；自己的内容用 me',
    })
  }
  return id
}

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
  // 分类浏览：--category 是 item categories 输出的 frontCategoryId 取值（分类频道）
  const category = typeof ctx.options.category === 'string' ? ctx.options.category.trim() : ''
  if (category) {
    if (/[^\w-]/.test(category)) {
      throw new CatbusError('USAGE', `分类取值不合法：${category}`, { hint: '取值见 catbus dewu item categories <关键词>（frontCategoryId 组）' })
    }
    filterData['frontCategoryId'] = category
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

/**
 * 评论列表（得物）。三种：帖子评论（GET /sns-itr/v1/reply/content-reply-list，纯 Node）、
 * 商品评价（GET /sns-rec/v1/dp/content/folded-list，纯 Node，App 商品详情「评价」页签），
 * 以及省略参数时的「我的评论」（GET /sns-rec/v1/uhomepage/replies，走桥——登录私有数据
 * 绑活会话身份，同 user-index）。参数是商品 URL 时按商品处理；纯 ID 时要加 --product，
 * 否则按帖子处理（AGENTS 4.8）。楼中楼在 child.replyList 里预览，楼中楼翻页未接。
 */
export async function commentList(ctx: HandlerContext): Promise<{ data: Comment[]; page: Page }> {
  const arg = String(ctx.args.item ?? '')
  const limit = typeof ctx.options.limit === 'number' ? ctx.options.limit : PAGE_DEFAULT
  // 省略参数 = 我的评论（App 用户主页「评论」页签的接口）
  if (!arg.trim()) {
    const self = selfUserId(ctx)
    if (!self) {
      throw new CatbusError('AUTH_REQUIRED', '查看自己的评论需要先登录', {
        hint: 'catbus dewu auth login（或 auth import）',
      })
    }
    const r = await bridgeIdentityRequest(ctx, {
      path: '/sns-rec/v1/uhomepage/replies',
      method: 'GET',
      query: [
        ['userId', self],
        ['lastId', typeof ctx.cursor === 'string' ? ctx.cursor : ''],
        ['limit', limit],
        ['type', 0],
      ],
    })
    const comments = myReplyEntries(r).map((e) => myReplyToComment(e, self, e))
    const { nextCursor } = myReplyPageInfo(r)
    const hasMore = nextCursor != null && comments.length > 0
    return paged(comments, nextCursor, hasMore)
  }
  const asProduct = ctx.options.product === true
  // 商品 URL（含 productId/spuId 参数）自动按商品处理；纯 ID 要 --product
  const goodsFromUrl = parseGoodsId(arg)
  const isGoods = asProduct || (goodsFromUrl != null && !NUMERIC_RE.test(arg.trim()))
  if (isGoods) {
    const spuId = goodsFromUrl
    if (!spuId) {
      throw new CatbusError('USAGE', '参数不是商品 id 或商品页链接', {
        hint: '商品 id（spuId）或商品页链接；帖子评论用 catbus dewu comment list <帖子>',
      })
    }
    const client = new DewuClient(ctx)
    const r = await api.productReviewList(client, spuId, { limit, lastId: ctx.cursor ?? undefined })
    const comments = feedListEntries(r).map((e) => reviewToComment(e, spuId, e))
    const { nextCursor } = feedListPageInfo(r)
    const hasMore = nextCursor != null && comments.length > 0
    return paged(comments, nextCursor, hasMore)
  }
  const id = parsePostId(arg)
  if (!id) {
    throw new CatbusError('USAGE', '参数不是帖子 id 或帖子链接（得物的评论挂在帖子上）', {
      hint: 'catbus dewu comment list <帖子 id 或 https://www.dewu.com/trend/<id>>；商品评价传商品 id 加 --product，或直接传商品链接',
    })
  }
  const client = new DewuClient(ctx)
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
  const selfId = selfUserId(ctx)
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

// ------------------------------------------------------------ 用户主页动态（sns-rec uhomepage/contents，纯 Node）

/**
 * 用户的帖子列表（GET /sns-rec/v1/uhomepage/contents，纯 Node 实测 200）。
 * 省略 <user> 时为当前账号（me）；游标 data.lastId。
 */
export async function postList(ctx: HandlerContext): Promise<{ data: Item[]; page: Page }> {
  const userId = resolveSelfOrOther(ctx, ctx.args.user, '帖子')
  if (!userId) throw new CatbusError('USAGE', '缺少用户参数', {})
  const client = new DewuClient(ctx)
  const limit = typeof ctx.options.limit === 'number' ? ctx.options.limit : PAGE_DEFAULT
  const r = await api.uhomepageContents(client, userId, { limit, lastId: ctx.cursor ?? undefined })
  const items = feedListEntries(r).map((e) => userPostItem(e, e))
  const { nextCursor } = feedListPageInfo(r)
  const hasMore = nextCursor != null && items.length > 0
  return paged(items, nextCursor, hasMore)
}

/** 用户的关注列表（GET /sns-user-biz/v1/user/follow-list，纯 Node）。省略 <user> 时为当前账号。 */
export async function userFollowing(ctx: HandlerContext): Promise<{ data: User[]; page: Page }> {
  const userId = resolveSelfOrOther(ctx, ctx.args.user, '关注列表')
  if (!userId) throw new CatbusError('USAGE', '缺少用户参数', {})
  const client = new DewuClient(ctx)
  const limit = typeof ctx.options.limit === 'number' ? ctx.options.limit : PAGE_DEFAULT
  const r = await api.followList(client, userId, { limit, lastId: ctx.cursor ?? undefined })
  const users = userRelationEntries(r).map((e) => userRelationItem(e, e))
  const { nextCursor } = feedListPageInfo(r)
  const hasMore = nextCursor != null && users.length > 0
  return paged(users, nextCursor, hasMore)
}

/** 用户的粉丝列表（GET /sns-user-biz/v1/user/fans-list，纯 Node）。省略 <user> 时为当前账号。 */
export async function userFollowers(ctx: HandlerContext): Promise<{ data: User[]; page: Page }> {
  const userId = resolveSelfOrOther(ctx, ctx.args.user, '粉丝列表')
  if (!userId) throw new CatbusError('USAGE', '缺少用户参数', {})
  const client = new DewuClient(ctx)
  const limit = typeof ctx.options.limit === 'number' ? ctx.options.limit : PAGE_DEFAULT
  const r = await api.fansList(client, userId, { limit, lastId: ctx.cursor ?? undefined })
  const users = userRelationEntries(r).map((e) => userRelationItem(e, e))
  const { nextCursor } = feedListPageInfo(r)
  const hasMore = nextCursor != null && users.length > 0
  return paged(users, nextCursor, hasMore)
}

// ------------------------------------------------------------ 搜索发现词（lexicon，走桥）

/** 搜索联想（POST /api/v1/app/search/lexicon/v2/suggestion，走桥）。body 字段照 App 反编译。 */
export async function keywordSuggest(ctx: HandlerContext): Promise<Keyword[]> {
  const kw = String(ctx.args.prefix ?? '').trim()
  if (!kw) throw new CatbusError('USAGE', '缺少输入的前缀', { hint: 'catbus dewu keyword suggest <前缀>' })
  const r = await bridgeIdentityRequest(ctx, {
    path: '/api/v1/app/search/lexicon/v2/suggestion',
    body: { title: kw, contentGuideType: '0', suggestSource: 'search', searchSource: 'search', ext: {} },
  })
  return suggestionKeywords(r)
}

/** 热搜词（GET /api/v1/app/search/lexicon/v1/rank_words，走桥；App 搜索页的热榜）。 */
export async function keywordHot(ctx: HandlerContext): Promise<Keyword[]> {
  const r = await bridgeIdentityRequest(ctx, { path: '/api/v1/app/search/lexicon/v1/rank_words', method: 'GET' })
  return rankKeywords(r)
}

// ------------------------------------------------------------ 相似商品（similar-spu-list，走桥）

/** 相似商品 / 同款推荐（POST /api/v1/app/index/ice/similar/similar-spu-list，走桥）。 */
export async function itemRelated(ctx: HandlerContext): Promise<{ data: Item[]; page: Page }> {
  const id = parseGoodsId(String(ctx.args.item ?? ''))
  if (!id) {
    throw new CatbusError('USAGE', '参数不是商品 id 或商品页链接', {
      hint: '商品 id（spuId）或 https://www.dewu.com/router/goods/Index?productId=<id>',
    })
  }
  const r = await bridgeIdentityRequest(ctx, {
    path: '/api/v1/app/index/ice/similar/similar-spu-list',
    body: { spuId: NUMERIC_RE.test(id) ? Number(id) : id },
  })
  // 响应没有翻页游标，一次取全
  return paged(similarEntries(r).map((e) => searchGoodsItem(e, e)), null, false)
}

// ------------------------------------------------------------ 个人中心（2026-12-05 第三批）

/**
 * 用户主页「赞过 / 收藏」页签（GET /sns-rec/v1/uhomepage/contents tab=1|2，纯 Node 实测 200）。
 * 公开页签（带 userId 即可）；省略 <user> 时为当前账号。游标 data.lastId。
 */
async function uhomepageTab(ctx: HandlerContext, tab: 1 | 2): Promise<{ data: Item[]; page: Page }> {
  const userId = resolveSelfOrOther(ctx, ctx.args.user, tab === 1 ? '赞过' : '收藏')
  if (!userId) throw new CatbusError('USAGE', '缺少用户参数', {})
  const client = new DewuClient(ctx)
  const limit = typeof ctx.options.limit === 'number' ? ctx.options.limit : PAGE_DEFAULT
  const r = await api.uhomepageContentsTab(client, userId, tab, { limit, lastId: ctx.cursor ?? undefined })
  const items = feedListEntries(r).map((e) => userPostItem(e, e))
  const { nextCursor } = feedListPageInfo(r)
  const hasMore = nextCursor != null && items.length > 0
  return paged(items, nextCursor, hasMore)
}

/** 赞过（App 用户主页「赞过」页签）。 */
export async function userLikes(ctx: HandlerContext): Promise<{ data: Item[]; page: Page }> {
  return uhomepageTab(ctx, 1)
}

/** 收藏的帖子（App 用户主页「收藏」页签）。 */
export async function userCollects(ctx: HandlerContext): Promise<{ data: Item[]; page: Page }> {
  return uhomepageTab(ctx, 2)
}

/**
 * 想要的商品（POST /api/v1/app/favorite/ice/merge/app/favorite/list，走桥——api/v1/app 族
 * 纯 Node 实测 460）。响应 data.response[] 一次取全、没有翻页游标；请求体用 App 同款最小集
 * （实测 {} 即 200）。
 */
export async function wantList(ctx: HandlerContext): Promise<{ data: Item[]; page: Page }> {
  const r = await bridgeIdentityRequest(ctx, { path: '/api/v1/app/favorite/ice/merge/app/favorite/list', body: {} })
  const items = wantEntries(r).map((e) => wantItem(e, e))
  return paged(items, null, false)
}

/**
 * 商品足迹（POST /sns-footmarks/v1/trace/spu-list）。虽然挂在 sns 前缀下，实测纯 Node
 * （与 App 同 JWT/SK/头族对齐矩阵）仍报「游客请登录」——我的足迹是登录私有数据、绑活会话
 * 身份（同 user-index 的身份族），走本机签名桥代发。请求体 {lastId}；游标 data.lastId
 * （rowKey，2026-12-05 实测：第一页 2 条 + lastId，第二页 0 条、lastId null）。
 */
export async function historyList(ctx: HandlerContext): Promise<{ data: Item[]; page: Page }> {
  const lastId = typeof ctx.cursor === 'string' ? ctx.cursor : ''
  const r = await bridgeIdentityRequest(ctx, { path: '/sns-footmarks/v1/trace/spu-list', body: { lastId } })
  const items = footmarksEntries(r).map((e) => footmarksItem(e, e))
  const nextCursor = idOrNull((r?.data ?? {})['lastId'])
  const hasMore = nextCursor != null && items.length > 0
  return paged(items, nextCursor, hasMore)
}

