import { filter, CATEGORY, PRODUCT } from '../../core/options.js'
import { definePlatform, handlers } from '../../core/registry.js'
import { z } from 'zod'
/**
 * 得物（毒 / Poizon）App 6.4.5（Android）——catbus 首个默认端为 app 的平台。
 * 上游是本地私有工程 DewuApis（纯算签名 + 18 个接口方法，见 UPSTREAM）；
 * 签名（newSign / ltk / dhw / sendCaptcha sign）在 app/sign.ts、app/ltk.ts、app/dhw.ts 逐公式对拍。
 */
const { impl } = handlers(() => import('./app/commands.js'))

export default definePlatform({
  id: 'dewu',
  name: '得物',
  aliases: ['dw'],
  item: '商品',
  defaultEndpoint: 'app',
  // 得物风控：连发间隔过短会 460 抖动（红线 ≥1.2 秒），翻页间隔放宽到 1.5 秒
  pageInterval: 1500,
  endpoints: {
    // 得物没有 web 端
    web: 'planned',
    app: {
      guest: true,
      // 登录：短信验证码（auth login，unionLogin 纯算签名已闭合；485 滑块自动走人工兜底）+
      // 会话材料导入（auth import，设备一次导出的 session-live.json，含 ltk/dhw 材料）。
      login: { methods: ['sms'], default: 'sms' },
      // 登出：JWT 无状态、无服务端登出可调；钩子把设备材料存入本机设备库（core 删凭证前运行），
      // 登出后 auth login 从库里回填，不用重新 import
      logout: () => import('./app/profile.js').then((m) => m.logoutDeviceStash),
      commands: {
        'auth mint': impl('full', 'authMint', {
          summary: '铸造全新设备身份（uuid/sz_sk/游客 JWT；本地 RE 环境）',
          args: [{ name: 'uuid', optional: true, summary: '16hex 设备 uuid（缺省自动生成；同 uuid 重铸确定性；不能与 --count 一起用）' }],
          options: {
            script: z.string().optional().describe('铸造脚本路径（缺省读环境变量 CATBUS_DEWU_MINT）'),
            count: z.number().int().min(1).max(20).optional().describe('批量铸造 N 套全部入池（默认 1）'),
          },
          auth: 'optional',
          output: 'Account',
          note: '调本机铸造工厂（模拟器+frida 伪造 android_id → 服务端按上送 uuid 注册 → sz_sk 加密下发）；身份为游客态，登录再走 auth login。同 shumeiid 核的设备共用指纹核心。带 --count N（1–20）批量模式：循环单套铸造 N 次（间隔 ≥1.2 秒）全部入池，只输出 {minted, uuids} 批量汇总、不动当前账号（输出类型因此随是否给 --count 而变，见 AGENTS 4.7）；不给 --count 的行为不变（铸造产物落到当前账号，输出 Account）',
        }),
        'auth login': impl('full', 'authLogin', {
          summary: '短信验证码登录（发码 → 输码 → unionLogin）',
          supports: ['phone', 'code', 'autoBind'],
          auth: 'optional',
          output: 'Account',
          note: '前置：账号要有设备签名材料（uuid+sz_sk，先 auth import；服务端校验二者绑定，裸游客 401 签名认证失败）。登录态只有 JWT/duloginToken，ltk/dhw 材料要再 auth import 叠加。发码触发滑块（485）时按提示在得物 App 完成后继续',
        }),
        'auth rotate': impl('full', 'authRotate', {
          summary: '轮换设备：从本机设备池挑另一套健康的已注册材料整份替换当前账号（登录态清空）',
          args: [],
          auth: 'optional',
          output: 'Account',
          note: '纯 Node，不依赖模拟器。服务端注册态纯 Node 造不出新对（封印未闭合），轮换来源是设备池（auth import / auth mint 自动入池，每套都有注册态）；池里没有其他 uuid 时报 USAGE。轮换后重新 auth login 短信登录。跳过 cooldown 中的设备（403「设备环境异常」拉黑，~3 小时自愈）与 expired；可用的全部冷却时报 USAGE 并带最早冷却剩余时间',
        }),
        'auth pool': impl('full', 'authPool', {
          summary: '设备池概览：每套材料的健康状态与冷却剩余',
          args: [],
          output: 'DevicePoolRow[]',
          auth: 'optional',
          note: '池是本机 cache/dewu/app-device-pool.json（auth import / auth mint 自动入池）。health：ok 可用；cooldown 被 403「设备环境异常」拉黑（约 3 小时自愈，冷却剩余在 cooldown_remaining，过点读时自动回 ok）；expired 材料缺 uuid/sz_sk。current 标当前账号在用的设备。只读本地文件，不联网',
        }),
        'auth import': impl('full', 'authImport', {
          summary: '导入会话材料（设备一次导出的 session-live.json）',
          args: [{ name: 'file', summary: '会话材料 JSON（session-live.json）' }],
          auth: 'optional',
          output: 'Account',
          note: '材料里的风控头（sks/skc/skt/adi/stoken）会被丢弃：跨会话复用会触发 460',
        }),
        'auth status': impl('partial', 'authStatus', {
          note: '得物没有「当前用户」接口：只检查本地有没有 JWT、是否过期，不发在线请求',
        }),

        'feed list': impl('full', 'feedList', {
          summary: '首页商品流（推荐流）',
          note: '对应 App 首页 ice/shopping；商品条目字段映射保守（响应形状无对拍真值），精确字段用 --raw；商品流有 IP 风控，可能返回 460',
          options: { kind: filter.kind('recommend') },
        }),
        'item get': impl('full', 'itemGet', {
          summary: '商品详情',
          auth: 'optional',
          note: '纯 Node（2026-12-05 无设备实测：POST body 预填 loginToken + 头 cookieToken=duloginToken，见 AGENTS 5.12）。参数接受商品 id（spuId）或商品页链接',
        }),
        'item search': impl('full', 'itemSearch', {
          summary: '搜索商品',
          paged: true,
          note: '纯 Node（同 item get 的无设备形态）。筛选贴合 App：品牌（id 或名称，名称按筛选面板解析）、尺码、价格区间（元）、服务、分类（frontCategoryId）；销量 / 新品等其余排序接口语义未实测，未暴露。筛选取值见 item categories',
          options: {
            sort: filter.sort('general', 'price_asc', 'price_desc'),
            category: CATEGORY,
            brand: z.string().optional().describe('品牌（id 或名称；取值见 item categories）'),
            size: z.string().optional().describe('尺码，如 42、36.5（取值见 item categories）'),
            'price-min': z.number().nonnegative().optional().describe('价格下限（元）'),
            'price-max': z.number().nonnegative().optional().describe('价格上限（元）'),
            service: z.string().optional().describe('服务，如 has_price（仅看有货）；取值见 item categories'),
          },
        }),
        'item categories': impl('full', 'itemCategories', {
          summary: '搜索筛选面板（品牌 / 尺码 / 服务 / 价格区间 / 分类）',
          args: [{ name: 'keyword', optional: true, summary: '搜索词（面板随关键词变化，空时只有价格区间）' }],
          note: '纯 Node（同 item get）。输出 Category[]：id 是筛选取值（--brand / --size / --service / --category / 价格区间的 value），parent_id 是面板（brandId / property / service / price / frontCategoryId）；cpv 组（季节 / 主色等属性筛选）取值是平台内部属性 id，不复用为命令取值，不输出',
        }),
        'item related': impl('full', 'itemRelated', {
          summary: '相似商品 / 同款推荐',
          args: [{ name: 'item', summary: '商品 id（spuId）或商品页链接' }],
          output: 'Item[]',
          auth: 'optional',
          note: '纯 Node（同 item get）；商品详情页底部「相似商品推荐」',
        }),
        'user followers': impl('full', 'userFollowers', {
          summary: '用户的粉丝列表',
          note: 'sns-user-biz fans-list，纯 Node 直发（实测无风控）；<user> 是 userId 或用户主页链接，省略时为当前账号（me）',
        }),
        'user following': impl('full', 'userFollowing', {
          summary: '用户的关注列表',
          note: 'sns-user-biz follow-list，纯 Node 直发（实测无风控）；<user> 是 userId 或用户主页链接，省略时为当前账号（me）',
        }),
        'keyword suggest': impl('full', 'keywordSuggest', {
          summary: '搜索联想词',
          note: '纯 Node（2026-12-05 无设备实测）；联想词没有热度数据，heat 为 null',
        }),
        'keyword hot': impl('full', 'keywordHot', {
          summary: '热搜词（得物热榜）',
          note: '纯 Node（identity GET：canonical 的 loginToken 用真实 duloginToken、不发 dhw/ltk，2026-12-05 无设备实测）；App 搜索页的热榜，heat 为 null',
        }),
        'item media': 'none',
        'item download': 'none',
        'user get': impl('full', 'userGet', {
          summary: '用户资料（me 或指定用户）',
          auth: 'required',
          note: 'me（或自己的 userId）走 POST user-index（纯 Node 2026-12-05 无设备实测：POST body 预填 loginToken + 头 cookieToken=duloginToken，见 AGENTS 5.12）；其他用户走 sns-user-biz profile-visit（纯 Node，实测无风控），参数接受 userId 或用户主页链接。风控头族 sks/skc/skt/adi/stoken 经二分实验证明这些接口不校验（证据链在 UPSTREAM）',
        }),
        'post get': impl('full', 'postGet', {
          summary: '帖子详情（社区内容：晒物 / 鉴别 / 评测等）',
          args: [{ name: 'post', summary: '帖子 id（contentId）或帖子链接' }],
          output: 'Item',
          auth: 'optional',
          note: 'trend-detail 接口，纯 Node 直发（实测无风控）。kind 按媒体判：video / image / text',
        }),        'post search': impl('full', 'postSearch', {
          summary: '搜索社区内容',
          args: [{ name: 'keyword', summary: '关键词' }],
          output: 'Item[]',
          auth: 'optional',
          note: 'sns-rec content-list，纯 Node 直发。实测翻页需要 App 会话态（游标传回服务端报参数不合法），只有第一页；--type video|image 过滤内容形式',
          options: { type: filter.type('video', 'image') },
        }),
        'post list': impl('full', 'postList', {
          summary: '用户的帖子列表',
          args: [{ name: 'user', optional: true, summary: '用户 id 或用户主页链接（省略时为当前账号）' }],
          output: 'Item[]',
          auth: 'optional',
          paged: true,
          note: 'sns-rec uhomepage/contents，纯 Node 直发（实测无风控）；游标 data.lastId',
        }),
        'user items': impl('full', 'userItems', {
          // 得物没有 item list：作者页的作品列表按 post list 走（同一实现）
          note: '与 post list 相同（sns-rec uhomepage/contents，userPostItem 归一化，纯 Node 直发）；游标 data.lastId',
        }),
        'comment list': impl('full', 'commentList', {
          summary: '评论列表（帖子评论 / 商品评价 / 我的评论）',
          args: [{ name: 'item', optional: true, summary: '帖子 id / 链接，或商品 id / 链接；省略时为当前账号的评论记录' }],
          options: { product: PRODUCT },
          auth: 'optional',
          paged: true,
          note: '参数是帖子 id 或帖子链接 → 帖子评论（sns-itr content-reply-list，纯 Node）；参数是商品 id 或链接 → 商品评价（sns-rec dp/content/folded-list，纯 Node，App「评价」页签）；省略参数 → 我的评论（sns-rec uhomepage/replies，identity GET 纯 Node，2026-12-05 无设备实测）。纯 ID 默认按帖子处理，加 --product 按商品处理（AGENTS 4.8）。楼中楼在 child.replyList 里预览，楼中楼翻页未接；我的评论的条目形状没有非空样本（测试账号无评论），归一化按回复/帖子两形状防御解析',
        }),
        'user likes': impl('full', 'userLikes', {
          summary: '用户赞过的帖子',
          args: [{ name: 'user', optional: true, summary: '用户 id 或用户主页链接（省略时为当前账号）' }],
          note: 'sns-rec uhomepage/contents tab=1，纯 Node 直发（实测无风控）；App 用户主页「赞过」页签；游标 data.lastId',
        }),
        'user collects': impl('full', 'userCollects', {
          summary: '用户收藏的帖子',
          args: [{ name: 'user', optional: true, summary: '用户 id 或用户主页链接（省略时为当前账号）' }],
          note: 'sns-rec uhomepage/contents tab=2，纯 Node 直发（实测无风控）；App 用户主页「收藏」页签（收藏的是帖子，商品收藏见 want list）；游标 data.lastId',
        }),
        'want list': impl('full', 'wantList', {
          summary: '想要的商品（App「我想要的」收藏）',
          args: [],
          output: 'Item[]',
          auth: 'required',
          paged: true,
          note: '纯 Node（2026-12-05 无设备实测：同 item get 的无设备形态）。响应一次取全、无翻页游标；条目按收藏时间倒序',
        }),
        'history list': impl('full', 'historyList', {
          summary: '浏览足迹（商品）',
          note: '纯 Node（2026-12-05 无设备实测：POST body 预填 loginToken，同 user-index）。游标 data.lastId（rowKey，实测第二页 0 条、lastId null 即结束）。App「我的足迹」的商品页签；内容 / 活动页签未接',
        }),
      },
    },
    pc: 'planned',
  },
})
