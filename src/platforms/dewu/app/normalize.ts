import * as n from '../../../core/normalize.js'
import type { Item, Media, User } from '../../../core/schemas.js'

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
