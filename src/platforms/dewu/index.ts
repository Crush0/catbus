import { filter } from '../../core/options.js'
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
          args: [{ name: 'uuid', optional: true, summary: '16hex 设备 uuid（缺省自动生成；同 uuid 重铸确定性）' }],
          options: { script: z.string().optional().describe('铸造脚本路径（缺省读环境变量 CATBUS_DEWU_MINT）') },
          auth: 'optional',
          output: 'Account',
          note: '调本机铸造工厂（模拟器+frida 伪造 android_id → 服务端按上送 uuid 注册 → sz_sk 加密下发）；身份为游客态，登录再走 auth login。同 shumeiid 核的设备共用指纹核心',
        }),
        'auth login': impl('full', 'authLogin', {
          summary: '短信验证码登录（发码 → 输码 → unionLogin）',
          supports: ['phone', 'code', 'autoBind'],
          auth: 'optional',
          output: 'Account',
          note: '前置：账号要有设备签名材料（uuid+sz_sk，先 auth import；服务端校验二者绑定，裸游客 401 签名认证失败）。登录态只有 JWT/duloginToken，ltk/dhw 材料要再 auth import 叠加。发码触发滑块（485）时按提示在得物 App 完成后继续',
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
        'item get': 'none',
        'item search': 'none',
        'item related': 'none',
        'item media': 'none',
        'item download': 'none',
        'item categories': 'none',
        'user get': impl('full', 'userGet', {
          summary: '用户资料（当前登录用户；me）',
          auth: 'required',
          note: 'biz-aggregate/me/user-index，只闭合了 me / 自己的 userId，别人的主页接口未拆。身份接口要求活会话风控头族 sks/skc/skt/adi/stoken（SZStone native 现算、每请求变、绑活会话，纯 Node 发不出、抓回重放也 460）——改由本机签名桥在模拟器 App 内代发（AGENTS 5.12）：配 CATBUS_DEWU_BRIDGE / dewu.bridge_url（默认 http://127.0.0.1:8765，只允许回环），缺桥报 USAGE、带桥但身份被打热报 RISK_CONTROL。桥是本机逆向依赖（python3 + frida + 模拟器），CI 不可用；风控头只在 App 内、不落 catbus',
        }),
        'comment list': 'none',
      },
    },
    pc: 'planned',
  },
})
