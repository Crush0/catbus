import * as n from '../../../core/normalize.js'
import type { Comment, Item, Keyword, Media, User } from '../../../core/schemas.js'

/**
 * ice/shopping（首页商品流）原始条目 → 统一 Item（kind 为 goods）。
 *
 * 注意：上游（DewuApis）只返回原始 JSON、不做解析；响应里商品条目的字段名目前没有
 * wire 真值可对拍（商品流有 IP 风控，采集环境之外返回 460）。这里的映射是保守的：
 * 先按得物 App 常见的字段名取，取不到时为 null；精确的原始字段用 --raw 看。
 * 拿到真实响应后按它收紧字段名。
 */

type Rec = Record<string, any>

function pick(entry: Rec, keys: string[]): any {
  for (const k of keys) {
    const v = entry?.[k]
    if (v != null && v !== '') return v
  }
  return undefined
}

function mediaList(entry: Rec): Media[] {
  const raw = pick(entry, ['images', 'imageUrls', 'imgUrls'])
  const one = pick(entry, ['image', 'imgUrl', 'logoUrl', 'picUrl', 'cover'])
  const list: any[] = Array.isArray(raw) ? raw : one != null ? [one] : []
  return list
    .map((m) => {
      const u = typeof m === 'string' ? m : (m?.url ?? m?.image_url ?? null)
      const url = n.url(u)
      return url ? n.media({ type: 'image', url }) : null
    })
    .filter((m): m is Media => m != null)
}

export function goodsItem(entry: Rec): Item {
  // wire 真值(2026-11-30 登录态实拍):条目 = {typeId, product{...}, extMap{itemId,cspuId}}
  // product.price 为分(int,priceType=1);extMap.itemId 即商品 id(与 spuId 一致)
  const prod: Rec = entry?.product && typeof entry.product === 'object' ? entry.product : entry
  const id = n.id(pick(prod, ['spuId', 'goodsId', 'id', 'productId']) ?? pick(entry?.extMap ?? {}, ['itemId', 'cspuId']))
  // wire 真值:price 为分(int,79900 = ¥799);换算成元,与 jd/闲鱼等平台的金额口径对齐
  const wirePrice = pick(prod, ['price', 'salePrice', 'minSalePrice', 'maxSalePrice', 'marketPrice'])
  const price = n.price(typeof wirePrice === 'number' ? wirePrice / 100 : wirePrice)
  return n.item({
    id,
    kind: 'goods',
    // 得物 H5 商品页链接(公开格式);条目自带链接字段时优先用条目的
    url: n.url(pick(prod, ['link', 'url', 'h5Url'])) ?? (id ? `https://www.dewu.com/router/goods/Index?productId=${id}` : null),
    title: n.str(pick(prod, ['title', 'name'])),
    text: n.str(pick(prod, ['subTitle', 'description', 'desc'])),
    author: null,
    created_at: n.time(pick(prod, ['sellDate', 'created_at', 'publishTime', 'createTime'])),
    cover: mediaList(prod)[0]?.url ?? null,
    media: mediaList(prod),
    stats: {
      views: n.count(pick(prod, ['viewCount', 'views', 'readCount'])),
      likes: n.count(pick(prod, ['likeCount', 'likes', 'praise'])),
      comments: n.count(pick(prod, ['commentCount', 'comments'])),
      collects: n.count(pick(prod, ['collectCount', 'wantCount'])),
      shares: n.count(pick(prod, ['shareCount'])),
    },
    price,
    status: null,
  })
}

/** 一次响应里的商品条目列表(wire 真值:data.hotList[],条目内 product/extMap;lastId 分页)。 */
export function feedEntries(resp: Rec): { entries: Rec[]; nextId: string | null } {
  const data = resp?.data
  if (!data || typeof data !== 'object') return { entries: [], nextId: null }
  const list = ['hotList', 'list', 'feedList', 'itemList', 'indexList', 'items']
    .map((k) => data[k])
    .find((v) => Array.isArray(v))
  const entries = (Array.isArray(list) ? list : [])
    .map((e: Rec) => (e?.product && typeof e.product === 'object' ? { ...e.product, extMap: e.extMap, typeId: e.typeId } : e))
  const nextId = n.idOrNull(data.lastId ?? data?.extInfo?.lastId)
  return { entries, nextId }
}

// ------------------------------------------------------------ 商品搜索 / 详情（entry/search 与 detailV5，桥代发）

/** 商品搜索响应里的商品条目（wire 2026-12-04 实测：dataType 0 = 商品卡，5 = 装饰卡没有商品）。 */
export function searchEntries(resp: Rec): Rec[] {
  const data = resp?.data
  const list = data && typeof data === 'object' && Array.isArray(data.productList) ? data.productList : []
  return list.filter((e: Rec) => e && typeof e === 'object' && (e.spuId != null || e.productId != null))
}

/** 商品搜索的游标信息：请求 page 从 0 起、响应 page 从 1 起，下一次请求 page = 响应 page。 */
export function searchPageInfo(resp: Rec): { nextCursor: string | null; total: number | null } {
  const data = resp?.data ?? {}
  const lastId = n.idOrNull(data.lastId)
  const page = typeof data.page === 'number' ? data.page : null
  const nextCursor = lastId != null && page != null ? JSON.stringify({ p: page, l: lastId }) : null
  const total = typeof data.total === 'number' ? data.total : null
  return { nextCursor, total }
}

/** 搜索条目（entry/search/list）→ 统一 Item（kind goods）。价格分 → 元。 */
export function searchGoodsItem(entry: Rec, raw?: unknown): Item {
  const id = n.id(entry.spuId ?? entry.productId)
  const wirePrice = entry.price ?? entry.minSalePrice ?? entry.soldPrice
  return n.item(
    {
      id,
      kind: 'goods',
      url: id ? `https://www.dewu.com/router/goods/Index?productId=${id}` : null,
      title: n.str(entry.title),
      text: n.str(entry.subTitle ?? entry.desc),
      author: null,
      created_at: n.time(entry.sellDate),
      cover: n.url(entry.logoUrl),
      media: [],
      stats: {},
      price: n.price(typeof wirePrice === 'number' ? wirePrice / 100 : wirePrice),
      status: null,
    },
    raw,
  )
}

/** 商品详情（detailV5）→ 统一 Item（kind goods）。 */
export function goodsDetailItem(resp: Rec, raw?: unknown): Item {
  const data = resp?.data ?? {}
  const det: Rec = data.detail && typeof data.detail === 'object' ? data.detail : data
  const id = n.id(det.spuId)
  const item = data.price?.item ?? {}
  const wirePrice = item.price ?? item.floorPrice ?? det.authPrice
  const images: any[] = Array.isArray(data.image?.spuImage?.images) ? data.image.spuImage.images : []
  const media = images
    .map((m: any) => {
      const url = n.url(m?.url)
      return url ? n.media({ type: 'image', url, width: m.width ?? null, height: m.height ?? null }) : null
    })
    .filter((m): m is Media => m != null)
  return n.item(
    {
      id,
      kind: 'goods',
      url: id ? `https://www.dewu.com/router/goods/Index?productId=${id}` : null,
      title: n.str(det.title),
      text: n.str(det.subTitle) ?? n.str(det.desc),
      author: null,
      created_at: n.time(det.sellDate),
      cover: media[0]?.url ?? n.url(det.logoUrl),
      media,
      stats: {},
      price: n.price(typeof wirePrice === 'number' ? wirePrice / 100 : wirePrice),
      status: null,
    },
    raw ?? data,
  )
}

// ------------------------------------------------------------ 社区帖子（trend-detail 与 content-list，纯 Node）

/** 帖子（trend-detail）→ 统一 Item。kind 按媒体判：视频 / 图文 / 纯文字。 */
export function postDetailItem(resp: Rec, raw?: unknown): Item {
  const det: Rec = resp?.data?.detail ?? {}
  const content: Rec = det.content ?? {}
  const id = n.id(content.contentId)
  const list: any[] = Array.isArray(content.media?.list) ? content.media.list : []
  const media = list
    .map((m: any) => {
      const url = n.url(m?.url)
      if (!url) return null
      const type = m?.mediaType === 'video' ? 'video' : 'image'
      return n.media({ id: n.idOrNull(m?.mediaId), type, url, width: m?.width ?? null, height: m?.height ?? null })
    })
    .filter((m): m is Media => m != null)
  const kind: Item['kind'] = media.some((m) => m.type === 'video') ? 'video' : media.length ? 'image' : 'text'
  const counter: Rec = det.counter ?? {}
  return n.item({
    id,
    kind,
    url: id ? `https://www.dewu.com/trend/${id}` : null,
    title: n.str(content.title),
    text: n.str(content.content),
    author: n.userRef({
      id: det.userInfo?.userId,
      name: det.userInfo?.userName,
      url: null,
      avatar: det.userInfo?.icon,
    }),
    created_at: n.time(content.createAt),
    cover: n.url(content.cover?.url) ?? media[0]?.url ?? null,
    media,
    stats: {
      views: n.count(counter.readNum),
      likes: n.count(counter.lightNum),
      comments: n.count(counter.replyNum),
      collects: n.count(counter.collectNum),
      shares: n.count(counter.shareNum),
    },
    price: null,
    status: null,
  }, raw ?? det)
}

/** 内容搜索条目（sns-rec/search/content-list）→ 统一 Item。feedType 非 0 的装饰卡没有 feed，跳过。 */
export function postSearchEntries(resp: Rec): Rec[] {
  const data = resp?.data
  const list = data && typeof data === 'object' && Array.isArray(data.list) ? data.list : []
  return list.filter((e: Rec) => e && typeof e === 'object' && e.feed && typeof e.feed === 'object')
}

export function postSearchItem(entry: Rec, raw?: unknown): Item {
  const feed: Rec = entry.feed ?? {}
  const content: Rec = feed.content ?? {}
  const id = n.id(content.contentId)
  // contentFormat 1 = 视频，0 = 图文（2026-12-04 实测，itemType 过滤两端一致）
  const video = content.contentFormat === 1
  const coverUrl = n.url(content.cover?.url)
  return n.item(
    {
      id,
      kind: video ? 'video' : 'image',
      url: id ? `https://www.dewu.com/trend/${id}` : null,
      title: n.str(content.feedTitle ?? content.title),
      text: null,
      author: n.userRef({ id: feed.userInfo?.userId, name: feed.userInfo?.userName, url: null, avatar: feed.userInfo?.icon }),
      created_at: null,
      cover: coverUrl,
      media: [],
      stats: {
        views: n.count(entry.counter?.readNum),
        likes: n.count(entry.counter?.lightNum),
        comments: null,
        collects: null,
        shares: null,
      },
      price: null,
      status: null,
    },
    raw ?? entry,
  )
}

// ------------------------------------------------------------ 帖子评论（sns-itr reply）

/** 回复（content-reply-list 条目）→ 统一 Comment。pid 为 0 是一级评论，其余是楼中楼。 */
export function replyToComment(entry: Rec, contentId: string, raw?: unknown): Comment {
  const list: any[] = Array.isArray(entry.media?.list) ? entry.media.list : []
  const media: Media[] = list
    .map((m: any) => {
      const url = n.url(m?.url)
      return url ? n.media({ type: m?.mediaType === 'video' ? 'video' : 'image', url }) : null
    })
    .filter((m): m is Media => m != null)
  return n.comment(
    {
      id: n.id(entry.replyId),
      item_id: n.id(entry.contentId) || contentId,
      parent_id: entry.pid ? n.id(entry.pid) : null,
      author: n.userRef({ id: entry.userInfo?.userId, name: entry.userInfo?.userName, url: null, avatar: entry.userInfo?.icon }),
      text: n.str(entry.content) ?? '',
      media,
      created_at: n.time(entry.createTime),
      stats: {
        likes: n.count(entry.counter?.lightNum),
        replies: n.count(entry.counter?.replyNum),
      },
    },
    raw ?? entry,
  )
}

/** 回复列表的游标（data.lastId）与总数。 */
export function replyPageInfo(resp: Rec): { nextCursor: string | null; total: number | null } {
  const data = resp?.data ?? {}
  return { nextCursor: n.idOrNull(data.lastId), total: n.count(data.total) }
}

// ------------------------------------------------------------ 用户主页动态 / 商品评价（uhomepage 与 dp/content，feed 形状与帖子搜索一致）

/**
 * feed 形状的响应列表（uhomepage/contents、dp/content/folded-list）：data.list[] 条目是
 * {feedType, feed:{userInfo, content, counter}, ...}，装饰卡（feedType 非 0、没有 feed）跳过。
 */
export function feedListEntries(resp: Rec): Rec[] {
  const data = resp?.data
  const list = data && typeof data === 'object' && Array.isArray(data.list) ? data.list : []
  return list.filter((e: Rec) => e && typeof e === 'object' && e.feed && typeof e.feed === 'object')
}

/** 用户主页动态 / 商品评价的游标：data.lastId（服务端下发的原样字符串）。 */
export function feedListPageInfo(resp: Rec): { nextCursor: string | null } {
  const data = resp?.data ?? {}
  const lastId = typeof data.lastId === 'string' && data.lastId ? data.lastId : typeof data.lastId === 'number' ? String(data.lastId) : null
  return { nextCursor: lastId }
}

/** 用户主页动态条目 → 统一 Item（title 取 content.title，正文取 content.content，计数取 feed.counter）。 */
export function userPostItem(entry: Rec, raw?: unknown): Item {
  const feed: Rec = entry.feed ?? {}
  const content: Rec = feed.content ?? {}
  const id = n.id(content.contentId)
  const counter: Rec = feed.counter ?? {}
  const video = content.contentFormat === 1 || content.contentType === 1
  const list: any[] = Array.isArray(content.media?.list) ? content.media.list : []
  const media = list
    .map((m: any) => {
      const url = n.url(m?.url)
      if (!url) return null
      return n.media({ id: n.idOrNull(m?.mediaId), type: m?.mediaType === 'video' ? 'video' : 'image', url, width: m?.width ?? null, height: m?.height ?? null })
    })
    .filter((m): m is Media => m != null)
  return n.item({
    id,
    kind: video && !media.some((m) => m.type === 'image') ? 'video' : media.length ? (media.some((m) => m.type === 'video') ? 'video' : 'image') : 'text',
    url: id ? `https://www.dewu.com/trend/${id}` : null,
    title: n.str(content.title) ?? n.str(content.feedTitle),
    text: n.str(content.content),
    author: n.userRef({ id: feed.userInfo?.userId, name: feed.userInfo?.userName, url: null, avatar: feed.userInfo?.icon }),
    created_at: n.time(content.createAt),
    cover: n.url(content.cover?.url) ?? media[0]?.url ?? null,
    media,
    stats: {
      views: n.count(counter.readNum),
      likes: n.count(counter.lightNum),
      comments: n.count(counter.replyNum),
      collects: n.count(counter.collectNum),
      shares: n.count(counter.shareNum),
    },
    price: null,
    status: null,
  }, raw ?? entry)
}

/** 商品评价条目（dp/content/folded-list 行）→ 统一 Comment（contentId 是评价帖子的内容 id）。 */
export function reviewToComment(entry: Rec, spuId: string, raw?: unknown): Comment {
  const feed: Rec = entry.feed ?? {}
  const content: Rec = feed.content ?? {}
  const list: any[] = Array.isArray(content.media?.list) ? content.media.list : []
  const media: Media[] = list
    .map((m: any) => {
      const url = n.url(m?.url)
      return url ? n.media({ type: m?.mediaType === 'video' ? 'video' : 'image', url }) : null
    })
    .filter((m): m is Media => m != null)
  return n.comment(
    {
      id: n.id(content.contentId),
      item_id: spuId,
      parent_id: null,
      author: n.userRef({ id: feed.userInfo?.userId, name: feed.userInfo?.userName, url: null, avatar: feed.userInfo?.icon }),
      text: n.str(content.content) ?? '',
      media,
      created_at: n.time(content.createAt),
      stats: {
        likes: n.count(feed.counter?.lightNum),
        replies: n.count(feed.counter?.replyNum),
      },
    },
    raw ?? entry,
  )
}

// ------------------------------------------------------------ 相似商品（similar-spu-list，走桥）

/** 相似商品列表：data.list[] 条目是 {spuId, title, price(分), logoUrl, ...}，形状同搜索条目。 */
export function similarEntries(resp: Rec): Rec[] {
  const data = resp?.data
  const list = data && typeof data === 'object' && Array.isArray(data.list) ? data.list : []
  return list.filter((e: Rec) => e && typeof e === 'object' && e.spuId != null)
}

// ------------------------------------------------------------ 关注 / 粉丝列表（sns-user-biz follow-list / fans-list）

/**
 * follow-list / fans-list 的列表：data.list[] 条目是 {userInfo, isFollow, ...}；
 * unReadList 等其他数组忽略。
 */
export function userRelationEntries(resp: Rec): Rec[] {
  const data = resp?.data
  const list = data && typeof data === 'object' && Array.isArray(data.list) ? data.list : []
  return list.filter((e: Rec) => e && typeof e === 'object' && e.userInfo && typeof e.userInfo === 'object')
}

export function userRelationItem(entry: Rec, raw?: unknown): User {
  const u: Rec = entry.userInfo ?? {}
  return n.user(
    {
      id: n.id(u.userId),
      name: n.str(u.userName),
      handle: null,
      avatar: n.url(u.icon),
      url: null,
      bio: n.str(u.idiograph),
      stats: {},
    },
    raw ?? entry,
  )
}

// ------------------------------------------------------------ 搜索发现词（lexicon v2/suggestion 与 v1/rank_words，走桥）

/** 搜索联想（lexicon/v2/suggestion）→ Keyword[]。text 是联想词，heat 不提供为 null。 */
export function suggestionKeywords(resp: Rec): Keyword[] {
  const data = resp?.data
  const list = data && typeof data === 'object' && Array.isArray(data.list) ? data.list : []
  return list
    .filter((e: Rec) => e && typeof e === 'object' && typeof e.word === 'string' && e.word)
    .map((e: Rec) => n.keyword({ text: String(e.word), heat: null }))
}

/**
 * 热搜词（lexicon/v1/rank_words）→ Keyword[]。data.rankList[] 是榜（得物热榜等），
 * 每个 rankWords[] 是词：searchQuery 是搜索词、displayQuery 是展示词（可能带宣传语）。
 */
export function rankKeywords(resp: Rec): Keyword[] {
  const data = resp?.data
  const ranks = data && typeof data === 'object' && Array.isArray(data.rankList) ? data.rankList : []
  const out: Keyword[] = []
  for (const r of ranks) {
    const words = r && typeof r === 'object' && Array.isArray(r.rankWords) ? r.rankWords : []
    for (const w of words) {
      const text = typeof w?.searchQuery === 'string' && w.searchQuery ? w.searchQuery : typeof w?.displayQuery === 'string' ? w.displayQuery : null
      if (text) out.push(n.keyword({ text, heat: null }))
    }
  }
  return out
}

// ------------------------------------------------------------ 用户

/** 其他用户主页（profile-visit）→ 统一 User。 */
export function otherUserFromProfileVisit(resp: Rec, fallbackId: string, raw?: unknown): User {
  const d = resp?.data ?? {}
  const u: Rec = d.userInfo ?? {}
  const total: Rec = d.total ?? {}
  const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null)
  return n.user(
    {
      id: n.id(u.userId) || fallbackId,
      name: n.str(u.userName),
      handle: null,
      avatar: n.url(u.icon),
      url: null,
      bio: n.str(u.idiograph),
      stats: {
        followers: num(total.fansNum),
        following: num(total.followNum),
        items: num(total.trendsNum),
        likes: null,
      },
    },
    raw ?? d,
  )
}

/** 个人主页（me/user-index）→ 统一 User。响应形状无对拍真值：保守浅扫常用字段，缺省 null。 */
export function userFromIndex(data: Rec, fallbackId: string): User {
  const d = data ?? {}
  // 实测（2026-12-04）：user-index 的 data 是模块化布局，用户在 modules[key=userHeader].userInfo
  // （userId/userName/icon/idiograph；mobile 是手机号，不取不输出）
  const header = ((d.modules as Rec[] | undefined) ?? [])
    .filter((m) => m && m.key === 'userHeader')
    .map((m) => (m.data ?? {}) as Rec)
    .find((x) => x.userInfo != null)
  const u = (header?.userInfo ?? d) as Rec
  const pick = (src: Rec, ...keys: string[]): string | null => {
    for (const k of keys) {
      const v = src[k]
      if (typeof v === 'string' && v) return v
      if (typeof v === 'number' && Number.isFinite(v)) return String(v)
    }
    return null
  }
  return {
    id: pick(u, 'userId', 'user_id', 'uid', 'id') ?? fallbackId,
    name: pick(u, 'nickname', 'userName', 'nickName', 'name'),
    handle: null,
    avatar: pick(u, 'avatar', 'headImg', 'head_img', 'headPic', 'icon', 'img', 'logo'),
    url: null,
    bio: pick(u, 'signature', 'idiograph', 'bio', 'intro', 'personalSignature'),
    stats: {
      followers: pick(u, 'fansNum', 'followerCount', 'fans') == null ? null : Number(pick(u, 'fansNum', 'followerCount', 'fans')),
      following: null,
      items: null,
      likes: null,
    },
  }
}

// ------------------------------------------------------------ 个人中心（2026-12-05 第三批）

/** 想要列表（favorite/merge favorite/list）条目：data.response[]，一次取全、无翻页游标。 */
export function wantEntries(resp: Rec): Rec[] {
  const data = resp?.data
  const list = data && typeof data === 'object' && Array.isArray(data.response) ? data.response : []
  return list.filter((e: Rec) => e && typeof e === 'object' && e.spuId != null)
}

/** 想要条目 → 统一 Item（kind goods）。价格分 → 元；收藏时间 favoriteTime（秒）为 created_at。 */
export function wantItem(entry: Rec, raw?: unknown): Item {
  const fav: Rec = entry.favoriteProperties && typeof entry.favoriteProperties === 'object' ? entry.favoriteProperties : {}
  const id = n.id(entry.spuId)
  const wirePrice = entry.showPrice ?? entry.minPrice ?? entry.price
  const properties = n.str(fav.properties)
  return n.item(
    {
      id,
      kind: 'goods',
      url: id ? `https://www.dewu.com/router/goods/Index?productId=${id}` : n.url(entry.redirectUrl),
      title: n.str(fav.name),
      // 规格名（properties：「拜仁慕尼黑」）放正文；propertiesJson 形态兜底
      text: properties ?? null,
      author: null,
      created_at: n.time(entry.favoriteTime),
      cover: n.url(fav.logoUrl),
      media: [],
      stats: {},
      price: n.price(typeof wirePrice === 'number' ? wirePrice / 100 : wirePrice),
      // isDel/isHide 的条目 App 里仍显示（置灰），不下架的输出 null
      status: entry.isOff === 1 ? 'off_shelf' : null,
    },
    raw ?? entry,
  )
}

/**
 * 商品足迹（sns-footmarks trace/spu-list）：data.list[] 是按天分组的 {day, list[{}]}，
 * data.head.list[] 是「经常浏览」汇总（同条目形状）。摊平成条目列表。
 */
export function footmarksEntries(resp: Rec): Rec[] {
  const data = resp?.data
  if (!data || typeof data !== 'object') return []
  const out: Rec[] = []
  // 顺序照 App「我的足迹」:先「经常浏览」汇总,再按天的浏览记录
  for (const e of data.head && typeof data.head === 'object' && Array.isArray(data.head.list) ? data.head.list : []) {
    if (e && typeof e === 'object') out.push(e)
  }
  for (const group of Array.isArray(data.list) ? data.list : []) {
    if (group && typeof group === 'object' && Array.isArray(group.list)) out.push(...group.list)
  }
  return out.filter((e: Rec) => e && typeof e === 'object' && e.spuId != null)
}

/** 足迹条目 → 统一 Item（kind goods）。浏览时间 time（毫秒）为 created_at。 */
export function footmarksItem(entry: Rec, raw?: unknown): Item {
  const id = n.id(entry.spuId)
  const wirePrice = entry.price
  return n.item(
    {
      id,
      kind: 'goods',
      url: id ? `https://www.dewu.com/router/goods/Index?productId=${id}` : n.url(entry.redirect),
      title: n.str(entry.title),
      text: n.str(entry.tips) || null,
      author: null,
      created_at: entry.time != null ? n.time(entry.time) : null,
      cover: n.url(entry.logoUrl),
      media: [],
      stats: {},
      price: n.price(typeof wirePrice === 'number' ? wirePrice / 100 : wirePrice),
      status: entry.isOff === 1 ? 'off_shelf' : null,
    },
    raw ?? entry,
  )
}

/**
 * 我的评论（uhomepage/replies）。测试账号没有评论记录，条目形状没有非空样本可对拍；
 * 按 sns 回复（replyId…）与帖子 feed（content.contentId…）两形状防御解析，拿到真实
 * 样本后再收紧。
 */
export function myReplyEntries(resp: Rec): Rec[] {
  const data = resp?.data
  const list = data && typeof data === 'object' && Array.isArray(data.list) ? data.list : []
  return list.filter((e: Rec) => e && typeof e === 'object')
}

export function myReplyToComment(entry: Rec, selfId: string, raw?: unknown): Comment {
  const feed: Rec | undefined = entry.feed && typeof entry.feed === 'object' ? entry.feed : undefined
  const content: Rec = (feed?.content ?? entry.content ?? {}) as Rec
  const u: Rec = (feed?.userInfo ?? entry.userInfo ?? {}) as Rec
  const counter: Rec = (feed?.counter ?? entry.counter ?? {}) as Rec
  const list: any[] = Array.isArray(content.media?.list) ? content.media.list : []
  const media: Media[] = list
    .map((m: any) => {
      const url = n.url(m?.url)
      return url ? n.media({ type: m?.mediaType === 'video' ? 'video' : 'image', url }) : null
    })
    .filter((m): m is Media => m != null)
  const id = n.idOrNull(entry.replyId) ?? n.idOrNull(content.contentId) ?? n.idOrNull(entry.id)
  // 被评论的对象：feed 形状是被评论的帖子（contentId），回复形状是 contentId 字段
  const target = n.idOrNull(entry.contentId) ?? n.idOrNull(content.contentId)
  return n.comment(
    {
      id: id ?? '',
      item_id: target ?? '',
      parent_id: entry.pid ? n.id(entry.pid) : null,
      author: n.userRef({ id: u.userId ?? selfId, name: u.userName, url: null, avatar: u.icon }),
      text: n.str(entry.content) ?? n.str(content.content) ?? '',
      media,
      created_at: n.time(entry.createTime ?? content.createAt),
      stats: {
        likes: n.count(counter.lightNum),
        replies: n.count(counter.replyNum),
      },
    },
    raw ?? entry,
  )
}

/** 我的评论的游标（data.lastId）与总数（replyTotalInfo.allTotal）。 */
export function myReplyPageInfo(resp: Rec): { nextCursor: string | null; total: number | null } {
  const data = resp?.data ?? {}
  const lastId = typeof data.lastId === 'string' && data.lastId ? data.lastId : null
  const total = n.count(data.replyTotalInfo?.allTotal)
  return { nextCursor: lastId, total }
}
