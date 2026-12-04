import * as n from '../../../core/normalize.js'
import type { Comment, Item, Media, User } from '../../../core/schemas.js'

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
