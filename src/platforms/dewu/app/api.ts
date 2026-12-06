import type { Scalar } from '../../../core/py.js'
import * as rand from '../../../core/rand.js'
import { formSign, mobileCipher, type QueryInput } from './sign.js'
import { APP_HOST, IPV4_HOST, M_HOST, type DewuClient } from './client.js'

/**
 * 得物接口面（上游：DewuApis/apis/dewu_apis.py，一个方法一个接口，字段与顺序照抄 wire 真值）。
 * 返回平台原始 JSON；业务码检查在 client.send 里。
 *
 * 与命令的关系（AGENTS 4.12：埋点 / 系统配置 / 弹窗合规类不暴露为命令）：
 * - iceShopping → `feed list`（首页商品流）；
 * - sendCaptcha / unionLogin / getVisitorUserId 是登录链材料：前两个用于 auth login；
 *   getVisitorUserId（游客注册）设备依赖，不做，只保留为签名管线的对拍入口；
 * - 其余为 App 冷启动的配置 / 资源 / 上报接口，不暴露为命令（见 docs/upstream-map.md）。
 */

// ice/shopping 的 abTest 默认值（bw-wire-pairs.json 逐字节照抄，2026-11 实抓）
export const DEFAULT_AB_TEST = [
  { name: 'Commodity_subject', value: '2' },
  { name: 'Commodity_chuanda', value: '1' },
  { name: 'V4925_feeds_banner', value: '0' },
  { name: 'v585_jgw_notice', value: '3' },
  { name: '571_IP_homepage_upgrade', value: '3' },
  { name: '572_IP_series_upgrade', value: '0' },
  { name: '572_IP_default_tab_test', value: '2' },
  { name: '573_IP_series_click_upgrade', value: '1' },
  { name: '578_IP_series_source_upgrade', value: '1' },
  { name: '574_Brand_qianghua', value: '5' },
  { name: 'v597_independent_product', value: '1' },
  { name: 'v597_loss_middle_module', value: '1' },
  { name: 'v597_newbie_one_two_adv', value: '1' },
  { name: '602_AI_switch', value: '0' },
]

// ice/shopping 的 extMap 默认值（字段与顺序照抄；lastVisitTime 每次现取）
export function defaultExtMap(now: number): Record<string, unknown> {
  return {
    goodAdvCount: 0,
    couponPositionType: '1',
    freqConfigList: '',
    cycleMaterialId: '0',
    materialId: '0',
    abOffLine: 'ice_index_575',
    bigScreenFlag: '0',
    isPreFetch630: '0',
    '553-HomeTopTest': '1',
    need_ceiling: '0',
    fids: '1620644616,1632309763,1671578583,1689115392,1682504138,1619674200',
    lastVisitTime: now,
  }
}

// ------------------------------------------------------------ GET 类

/** 登录节点信息。GET，无 query（仅 newSign）。 */
export const loginNodeInfo = (c: DewuClient) => c.get('/hacking-growth-app/v1/common/login-node-info')

/** 轻互动图标。GET，无 query（仅 newSign）。 */
export const lightIconGet = (c: DewuClient) => c.get('/sns-light/v1/light-icon/get')

/** 客户端配置。GET，query: scenes。 */
export const clientConf = (c: DewuClient, scenes: Scalar = 0) => c.get('/sns-conf/v1/config/client-conf', [['scenes', scenes]])

/** 启动初始化（m.dewu.com）。GET，query: webUserAgent/ipvx/isNewInstall。 */
export const clientInit = (c: DewuClient, webUserAgent = '', ipvx = '', isNewInstall: Scalar = 0) =>
  c.get('/client/init', [['webUserAgent', webUserAgent], ['ipvx', ipvx], ['isNewInstall', isNewInstall]], M_HOST)

/** 业务初始化（AB 开关上报）。GET，query: ab 开关键值对（wire 实抓默认三条）。 */
export const bizInit = (c: DewuClient, flags: Record<string, Scalar> = { abAIProfile: 1, abIdeaEntry592: 1, abAiTryonAlbumV598: 1 }) =>
  c.get('/sns-conf/v1/common/client/biz-init', Object.entries(flags).map(([k, v]) => [k, String(v)] as [string, string]))

/**
 * 隐私政策公告。POST 但 newSign 走 GET/query 族（wire 2026-11-29 实抓：
 * POST .../privacy-policy-notice?newSign=<32hex>，空 body），canonical timestamp 与头同值。
 */
export const privacyPolicyNotice = (c: DewuClient) => c.postForm('/hacking-growth-app/v1/common/dynamic/privacy-policy-notice', [])

/** 鉴别社区公告。GET，无 query（仅 newSign）。 */
export const discoveryNotice = (c: DewuClient) => c.get('/identify-discovery/v1/discovery/notice')

/** 游客态用户配置查询。GET，query: configId。 */
export const userConfigVisitorQuery = (c: DewuClient, configId: Scalar = 2) =>
  c.get('/api/v1/app/userConfig-biz/app/userConfigApi/visitor/query', [['configId', configId]])

/** 路由表版本信息。GET，query: routerVersion。 */
export const appRouterInfo = (c: DewuClient, routerVersion: Scalar = 725) =>
  c.get('/hacking-growth-app/v1/common/app-router/info', [['routerVersion', routerVersion]])

/** 搜索 AB 实验结果。GET，query: scene。 */
export const searchAbResult = (c: DewuClient, scene = 'photo_search') =>
  c.get('/api/v1/app/search/ice/search/ab/result', [['scene', scene]])

/** 离线资源包信息。GET，query: ts（13 位 ms，缺省现取）。 */
export const offlineResourceGet = (c: DewuClient, ts?: number) =>
  c.get('/api/v1/app/wireless-platform/offline-resource/get', [['ts', ts ?? rand.now()]])

/** 出口 IP 查询（ipv4.dewu.com 根路径，仅 newSign）。 */
export const ipv4 = (c: DewuClient) => c.get('/', [], IPV4_HOST)

// ------------------------------------------------------------ POST 类

export interface IceShoppingOptions {
  limit?: number
  lastId?: string
  lastBrandingId?: string
  homeVersion?: number
  customerState?: number
  newbieType?: number
  activeStatus?: number
  isHideModel?: boolean
  refreshFlag?: boolean
  abTest?: { name: string; value: string }[]
  extMap?: Record<string, unknown>
  loginToken?: string
  /** 追加进 extInfo 的字段（照上游 **ext_info）。 */
  extInfo?: Record<string, unknown>
}

/** 首页商品流（核心接口，分页 + abTest）。body 字段与顺序照抄 bw-wire-pairs.json。 */
export async function iceShopping(c: DewuClient, opts: IceShoppingOptions = {}): Promise<any> {
  const limit = opts.limit ?? 20
  const body: Record<string, unknown> = {
    abTest: opts.abTest ?? DEFAULT_AB_TEST,
    activeStatus: opts.activeStatus ?? 0,
    customerState: opts.customerState ?? 2,
    extInfo: { lastRecNum: String(limit), lastVideoPos: '[]', lastAILabelPos: '[]', ...(opts.extInfo ?? {}) },
    extMap: opts.extMap ?? defaultExtMap(rand.now()),
    homeVersion: opts.homeVersion ?? 1,
    isHideModel: opts.isHideModel ?? false,
    lastBrandingId: opts.lastBrandingId ?? '931',
    lastId: String(opts.lastId ?? '1'),
    limit,
    loginToken: opts.loginToken ?? c.session.duloginToken,
    newbieType: opts.newbieType ?? 2,
    platform: 'android',
    refreshFlag: opts.refreshFlag ?? false,
    timestamp: String(rand.now()),
    v: '6.4.5',
  }
  return c.postJson('/api/v1/app/index/ice/shopping', body)
}

/** 无线资源配置（动态化容器下发）。body 照抄 bw-wire-pairs.json。 */
export function resourceList(c: DewuClient, appType = 'dewu_hawk', appVersion = '6.4.5', minBaseVersion = '1.36.0'): Promise<any> {
  const body = {
    appType,
    appVersion,
    deviceId: c.session.uuid,
    loginToken: c.session.duloginToken,
    minBaseVersion,
    platform: 'android',
    timestamp: String(rand.now()),
    v: '6.4.5',
  }
  return c.postJson('/api/v1/app/wireless-resource-console/client/resourceList', body)
}

/** DNPS 规则匹配（弹窗/营销规则）。body 照抄 bw-wire-pairs.json。 */
export function dnpsRuleMatch(c: DewuClient, ruleId: Scalar = 798, sceneType: Scalar = 1): Promise<any> {
  const body = {
    loginToken: c.session.duloginToken,
    platform: 'android',
    ruleId,
    sceneType,
    timestamp: String(rand.now()),
    v: '6.4.5',
  }
  return c.postJson('/api/v1/app/dnps/v1/rule/match', body)
}

// ------------------------------------------------------------ 登录链

/** 游客注册：换取游客 userId 与 X-Auth-Token（JWT）。POST JSON，无凭证头（设备依赖，catbus 不做）。 */
export function getVisitorUserId(c: DewuClient): Promise<any> {
  const body = {
    loginToken: c.session.duloginToken,
    platform: 'android',
    timestamp: String(rand.now()),
    v: '6.4.5',
  }
  return c.postJson('/api/v1/app/user_core/users/getVisitorUserId', body)
}

export interface SendCaptchaOptions {
  mobile?: string
  mobileParam?: string
  msgType?: number
  typeId?: number
  riskTypeId?: number
  countryCode?: string
  /** canonical 的 uuid 覆写：SK 的服务端注册 uuid（2026-12-06 定案，缺省 = 会话 uuid）。 */
  signUuid?: string
}

/**
 * 发短信验证码。POST form + query newSign；mobile = AES 加盐（不是 MD5），
 * sign = md5(canonical + 尾常量)（签名 map 不含 msgType）。
 */
export function sendCaptcha(c: DewuClient, opts: SendCaptchaOptions): Promise<any> {
  const typeId = String(opts.typeId ?? 1)
  const riskTypeId = String(opts.riskTypeId ?? 1)
  const countryCode = opts.countryCode ?? '86'
  const mobileParam = opts.mobileParam ?? mobileCipher(opts.mobile ?? '')
  const sign = formSign({ typeId, riskTypeId, mobile: mobileParam, cipherParam: 'mobile', countryCode }, undefined, opts.signUuid ?? c.session.uuid)
  const form: [string, Scalar][] = [
    ['msgType', opts.msgType ?? 0],
    ['typeId', typeId],
    ['riskTypeId', riskTypeId],
    ['mobile', mobileParam],
    ['countryCode', countryCode],
    ['cipherParam', 'mobile'],
    ['sign', sign],
  ]
  // 照上游 send_captcha：头里不带 dhw（导入了会话材料也不带）
  return c.postForm('/api/v1/app/user/ice/user/sendCaptcha', form, APP_HOST, { dhw: false, signUuid: opts.signUuid })
}

/** 提交验证码登录（unionLogin）。POST JSON；userName 与 sendCaptcha 的 mobile 同一 AES 加盐公式。 */
export function unionLogin(c: DewuClient, code: string, userName = '', mobile = '', type = 'code', countryCode: Scalar = 86): Promise<any> {
  const body: Record<string, unknown> = {
    cipherParam: 'userName',
    code,
    countryCode,
    loginToken: c.session.duloginToken,
    platform: 'android',
    timestamp: String(rand.now()),
    type,
    userName: userName || mobileCipher(mobile),
    v: '6.4.5',
  }
  return c.postJson('/api/v1/app/user_core/users/unionLogin', body)
}

// ------------------------------------------------------------ sns 社区 / 用户（纯 Node，无风控，2026-12-04 实测）

/**
 * 帖子详情（sns-cnt-center，社区内容）。GET，query: contentId + source（App 还带
 * spuOrderAb/pageType/fromPrevPage/abMap/extendMap，实测可省）。
 */
export const trendDetail = (c: DewuClient, contentId: string, source = '1') =>
  c.get('/sns-cnt-center/v1/content/trend-detail', [['contentId', contentId], ['source', source]])

/**
 * 帖子评论（sns-itr，一级评论 + 楼中楼预览）。GET，query: contentId/contentType/limit/lastId/
 * abMap 等；实测 contentId+contentType+limit+abMap 即可，lastId 是服务端游标。
 */
export const contentReplyList = (
  c: DewuClient,
  contentId: string,
  opts: { contentType?: number; limit?: number; lastId?: string; source?: string } = {},
) => {
  const q: [string, Scalar][] = [
    ['contentId', contentId],
    ['contentType', opts.contentType ?? 1],
    ['limit', opts.limit ?? 20],
    ['abMap', ''],
    ['voteId', 0],
    ['voteOptionId', 0],
  ]
  if (opts.source != null) q.push(['source', opts.source])
  if (opts.lastId) q.push(['lastId', opts.lastId])
  return c.get('/sns-itr/v1/reply/content-reply-list', q)
}

/** 其他用户主页（sns-user-biz，profile-visit）。GET，query: userId + source。 */
export const profileVisit = (c: DewuClient, userId: string, source = '1') =>
  c.get('/sns-user-biz/v1/user/profile-visit', [['userId', userId], ['source', source]])

/**
 * 社区内容搜索（sns-rec，图文/视频帖子）。POST JSON：keyword + currentSize（App 翻页游标，
 * 第一页 '0'）+ contentsNum + source；itemType 过滤（1 视频 / 3 图文，int 才合法）。
 * 实测翻页需要 App 会话态（lastId 传回服务端 900 参数不合法），catbus 只取第一页。
 */
export const contentSearch = (c: DewuClient, kw: string, opts: { itemType?: number } = {}) => {
  const body: Record<string, unknown> = {
    keyword: kw,
    currentSize: '0',
    contentsNum: 0,
    source: 0,
  }
  if (opts.itemType != null) body['itemType'] = opts.itemType
  return c.postJson('/sns-rec/v1/search/content-list', body)
}

export type { QueryInput }

/**
 * 个人主页（biz-aggregate/me/user-index，登录态）。2026-12-05 无设备实测：POST JSON 纯 Node
 * 可通（body 预填 loginToken + 头 cookieToken=duloginToken，见 client.ts），不再走签名桥。
 */
export const userIndex = (c: DewuClient) => c.postJson('/api/v1/app/biz-aggregate/me/user-index', {})

// ------------------------------------------------------------ 商品（identity 族，2026-12-05 无设备实测全部纯 Node）

/** 商品详情（POST /api/v1/app/index/ice/flow/product/detailV5）。App wire：data 信封加密，实测明文 body 服务端也接受。 */
export const detailV5 = (c: DewuClient, spuId: string) =>
  c.postJson('/api/v1/app/index/ice/flow/product/detailV5', { spuId: /^\d+$/.test(spuId) ? Number(spuId) : spuId })

/** 商品搜索（POST /api/v1/app/search/entry/search/list）。body 字段与顺序照 App 抓包（drain）。 */
export const entrySearchList = (c: DewuClient, body: Record<string, unknown>) =>
  c.postJson('/api/v1/app/search/entry/search/list', body)

/** 搜索筛选面板（POST /api/v1/app/search/entry/search/screen，item categories 数据源）。 */
export const entrySearchScreen = (c: DewuClient, title: string) =>
  c.postJson('/api/v1/app/search/entry/search/screen', { title, scene: 'trans_product', initFilter: {} })

/** 相似商品 / 同款推荐（POST /api/v1/app/index/ice/similar/similar-spu-list）。响应无翻页游标。 */
export const similarSpuList = (c: DewuClient, spuId: string) =>
  c.postJson('/api/v1/app/index/ice/similar/similar-spu-list', { spuId: /^\d+$/.test(spuId) ? Number(spuId) : spuId })

/** 搜索联想（POST /api/v1/app/search/lexicon/v2/suggestion）。body 字段照 App 反编译。 */
export const lexiconSuggestion = (c: DewuClient, kw: string) =>
  c.postJson('/api/v1/app/search/lexicon/v2/suggestion', {
    title: kw,
    contentGuideType: '0',
    suggestSource: 'search',
    searchSource: 'search',
    ext: {},
  })

/**
 * 热搜词（GET /api/v1/app/search/lexicon/v1/rank_words，App 搜索页热榜）。
 * identity GET：canonical 的 loginToken 必须是真实 duloginToken（服务端从 duloginToken 头
 * 取值校验），且不发 dhw/ltk（2026-12-05 纯 Node 实测 200，exp29 W1 —— 无设备，不再走桥）。
 */
export const rankWords = (c: DewuClient) => c.get('/api/v1/app/search/lexicon/v1/rank_words', [], APP_HOST, { identity: true })

// ------------------------------------------------------------ 个人中心 / 登录私有数据（identity GET / POST，纯 Node）

/**
 * 我的评论（GET /sns-rec/v1/uhomepage/replies，App 用户主页「评论」页签）。
 * identity GET：canonical 带真实 loginToken、头 cookieToken=duloginToken。游标 data.lastId。
 */
export const uhomepageReplies = (c: DewuClient, userId: string, opts: { limit?: number; lastId?: string } = {}) => {
  const q: [string, Scalar][] = [['userId', userId]]
  if (opts.limit != null) q.push(['limit', opts.limit])
  if (opts.lastId) q.push(['lastId', opts.lastId])
  q.push(['type', 0])
  return c.get('/sns-rec/v1/uhomepage/replies', q, APP_HOST, { identity: true })
}

/** 想要的商品（POST /api/v1/app/favorite/ice/merge/app/favorite/list）。data.response[] 一次取全。 */
export const favoriteMergeList = (c: DewuClient) => c.postJson('/api/v1/app/favorite/ice/merge/app/favorite/list', {})

/** 商品足迹（POST /sns-footmarks/v1/trace/spu-list）。游标 data.lastId（rowKey）。 */
export const traceSpuList = (c: DewuClient, lastId = '') => c.postJson('/sns-footmarks/v1/trace/spu-list', { lastId })

// ------------------------------------------------------------ 用户主页 / 关注粉丝（纯 Node，2026-12-04 实测）

/**
 * 用户主页动态（sns-rec uhomepage/contents，GET 纯 Node 实测 200）。
 * query: userId / type（App 页签：0 动态、1 视频）/ tab（0 自己的、1 赞过）/ limit / lastId（服务端游标）。
 */
export const uhomepageContents = (
  c: DewuClient,
  userId: string,
  opts: { type?: number; tab?: number; limit?: number; lastId?: string } = {},
) => {
  const q: [string, Scalar][] = [['userId', userId]]
  if (opts.tab != null) q.push(['tab', opts.tab])
  if (opts.type != null) q.push(['type', opts.type])
  if (opts.limit != null) q.push(['limit', opts.limit])
  if (opts.lastId) q.push(['lastId', opts.lastId])
  return c.get('/sns-rec/v1/uhomepage/contents', q)
}

/** 关注列表（sns-user-biz follow-list，GET 纯 Node）。游标 data.lastId。 */
export const followList = (c: DewuClient, userId: string, opts: { limit?: number; lastId?: string } = {}) => {
  const q: [string, Scalar][] = [['userId', userId]]
  if (opts.limit != null) q.push(['limit', opts.limit])
  if (opts.lastId) q.push(['lastId', opts.lastId])
  return c.get('/sns-user-biz/v1/user/follow-list', q)
}

/** 粉丝列表（sns-user-biz fans-list，GET 纯 Node）。游标 data.lastId（字符串）。 */
export const fansList = (c: DewuClient, userId: string, opts: { limit?: number; lastId?: string } = {}) => {
  const q: [string, Scalar][] = [['userId', userId]]
  if (opts.limit != null) q.push(['limit', opts.limit])
  if (opts.lastId) q.push(['lastId', opts.lastId])
  return c.get('/sns-user-biz/v1/user/fans-list', q)
}

/**
 * 商品评价列表（sns-rec dp/content/folded-list，GET 纯 Node 实测 200）。App 商品详情
 * 「评价」页签的数据源；query 字段与顺序照 App 抓包（无关的字段留空参与签名）。
 * 游标 data.lastId（形如 `{"es":"...|..."}` 的字符串，原样传回）。
 */
export const productReviewList = (c: DewuClient, spuId: string, opts: { limit?: number; lastId?: string } = {}) => {
  const q: [string, Scalar][] = [
    ['entryId', spuId],
    ['tab', 0],
    ['spuIds', ''],
    ['pvId', ''],
    ['extra', ''],
    ['flowType', 0],
    ['spuId', spuId],
    ['filterCspu', ''],
  ]
  if (opts.limit != null) q.push(['limit', opts.limit])
  if (opts.lastId) q.push(['lastId', opts.lastId])
  return c.get('/sns-rec/v1/dp/content/folded-list', q)
}

// ------------------------------------------------------------ 个人中心（2026-12-05 第三批，App「我的主页」各页签）

/**
 * 用户主页「赞过 / 收藏」页签（uhomepage/contents，GET 纯 Node 实测 200）。
 * tab=1 赞过、tab=2 收藏（0 动态，post list 在用）；公开页签，带 userId 即可。
 */
export const uhomepageContentsTab = (c: DewuClient, userId: string, tab: 1 | 2, opts: { limit?: number; lastId?: string } = {}) => {
  const q: [string, Scalar][] = [
    ['userId', userId],
    ['limit', opts.limit ?? 21],
    ['tab', tab],
    ['type', 0],
    ['seenNum', 0],
    ['gesture', 0],
    ['showSpu', 0],
  ]
  if (opts.lastId) q.push(['lastId', opts.lastId])
  return c.get('/sns-rec/v1/uhomepage/contents', q)
}
