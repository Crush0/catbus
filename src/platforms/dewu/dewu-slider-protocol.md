# 得物滑块验证码(risk-stone-captcha)协议拆解

> 2026-11-30,B1 阶段产物。来源:nyuntu.js 脱壳静态分析 + 真实 Chrome 动态观察 + hyperos 模拟器 App 实测(frida)。
> 本文档不含任何真实凭据;会话级样例(sessionId 等)为一次性测试值。

## 0. 总览

```
catbus / App                服务端
  │ POST /api/v1/app/user/ice/user/sendCaptcha (签名闭合,见 sign.ts)
  │   200 → 短信发出(结束)
  │   485 → {msg:"请校验验证码", data:{resultCode:485, sessionId:<88char>, type:2}}   ← sessionId 一次性
  │
  │ App:弹验证对话框(Dialog 内嵌 WebView → https://davstatic.dewu.com/captcha.html + /nyuntu.js)
  │       native evaluateJavascript 调 window.openCaptcha(<config JSON 字符串>)
  │       config = {data:{sessionId, type, platform, bcn, sk, bgList?, image?, idx?, ida?}, lang?, type?:'popup'|'inlay', success?, error?}
  │
  │ H5 控件渲染滑块(纯前端,挑战数据全部由 config 传入,**H5 不拉取挑战**)
  │ 用户拖拽 → 采集轨迹 xys[] → 加密信封 d → window.pixJS.vc(JSON)  ← JS→native 桥
  │
  │ native 解密/提交到服务端提交端点(未拆出,见 §4)→ 结果回调 window.verifySuccess(json)
  │   data.code ∈ {0,1} 成功
  │
  └ App 自动重发同一 sendCaptcha 请求(请求不带任何新参数)→ 200 短信发出
        结论:滑块通过后服务端把「可信状态」绑在设备/会话上下文上,重试原请求即可放行
```

## 1. 入口参数(B1 问 1)

- `captcha.html` 是空壳(defer 加载 `nyuntu.js` ≈190KB);**全部入口在 JS 全局函数**,URL 参数/cookie/postMessage 均不使用(控件代码无任何 `location` 读取)。
- `window.dewuCap(config)` — H5 侧入口。查找/创建 `<div id="dw-slider">`;`options=config, lang=config.lang||'zh'`。
- `window.openCaptcha(jsonString)` — native→H5 入口(App 内)。`JSON.parse` 整串后再 `JSON.parse` 其 `.data` 字段(data 是套层 JSON 字符串),随后走 dewuCap 同路。
- `window.verifySuccess(jsonString)` / `window.refreshSuccess(jsonString)` — native→H5 结果/刷新回调。verifySuccess 判 `data.code ∈ {0,'0',1,'1'}`。
- `config.data` 字段(控件代码读点穷举):`type`(数值,挑战类型:1=滑块、2=旋转拼图、3/4=点选/点字、0/6=其他)、`sessionId`、`platform`、`bcn`、`sk`、`bgList`(背景图列表:条目为 `https://davstatic...` URL 或加密载荷串)、`image`(type=4 点选整图)、`idx`/`ida`(type=3 点选索引/数据)、`feedback`。

## 2. 挑战图(B1 问 2)

- **挑战数据不由 H5 拉取**:控件内没有 challenge 类 XHR;`bgList`/`image` 全部由宿主(native)在 openCaptcha 时传入。
- 加密载荷(XDP3+… 前缀)在 H5 侧的解码函数已定位:逐字符 `charCodeAt(i) - 41813`,按 `trans[]` 掩码表还原,`btoa` 后作为 `'data:image/jpg;base64,'` 使用。解码失败走 `webpError` → report/error code 3000。
- bgList 条目若是 davstatic URL 则直接作 img src(即挑战图也可能直接是 CDN URL,由服务端下发何种形态待真实 485 样本确认)。
- App native 侧的挑战获取端点未拆出(见 §4),native 拉到挑战后组装 bgList 传给 WebView。

## 3. 提交(B1 问 3)

- 数据对象(控件内字段穷举):
  ```js
  { code: <checkCode>, sessionID: data.sessionId, bcn: data.bcn, platform: data.platform,
    sk: data.sk, type: data.type, jv: <设备/风控变量>, ld: <status>,
    image1/2/3: <html2canvas 页面截图 jpeg q=0.15 或 ''>,
    trace: <205571(xys) 轨迹序列化>, sign: <229433(data) 请求签名> }
  ```
- 轨迹:`xys[]` 为拖拽采样点列(touchmove 采样),`205571(xys)` 序列化后进 trace。轨迹细节(采样率/编码)在 205571 内,未完全反编译。
- 加密信封(uploadSlideData):
  1. `rand = 203611(48,16)` — 48 字符随机串;
  2. `enc1 = <RSA?>.getKey(36911).encrypt(rand)` → hex→base64(表驱动循环)得 `head`;
  3. `enc2 = 117319(JSON.stringify(payload), rand.substr(10,16))` — AES(内嵌 CryptoJS),**密钥取随机串第 10..25 位**;
  4. 提交体 `{ d: head + '​'(零宽空格) + enc2 }`。
- **传输路径分形态**:
  - App 内(WebView):`{d}` 经 `88555('vc', JSON)` → `window.pixJS.vc(json)`(Android)/`window.webkit.messageHandlers[?].postMessage`(iOS)→ **native 负责真实网络提交**。H5 内无直连提交端点。
  - H5 直连的只有旁路:`POST https://app.dewu.com/api/app/risk-stone-captcha/report/error` 与 `/report/feedback`,body 明文 JSON `{data:{sessionId,platform,bcn,...},code:<错误码>,bcn,platform,sessionID,bcv:'1.2.3.20260415'}`,无签名,响应 `{code:1,msg:'sucess'}`。已知错误码:3000=webpError(图片解码失败)。
- 因此「Node 复刻提交」需要:nyuntu 内嵌的 RSA 公钥常量(36911,字符串表内)+ AES 模式 + trace 编码 —— 静态提取工作量在字符串表(常量数组 7264 项数值已从脱壳产物导出),**尚未完成**。

## 4. 未闭合项(下一步)

> 2026-12-03 更新:§1/§2/§3 的「网页端(H5)」形态已全部闭合(见 §6)。仍开放的只有 **App native 侧**的两条端点与加解密常量的 Node 复刻 —— 而兜底已不再需要它们(纯浏览器闭环,slider-manual.ts)。

1. **native 挑战获取端点**:App 侧 485 后 native 拉挑战的接口。排查路径:
   - App 网络栈 = fork 版 okhttp(UA `okhttp/3.14.9.52-dewu`),部分请求走动态加载 dex 的独立 classloader —— frida hook 必须 `Java.enumerateClassLoaders` 全量挂 `okhttp3.RealCall`;
   - 也可 unpinning + Charles(SSL Proxying 已配 *.dewu.com,但 App okhttp 证书校验需先绕);
   - 触发 485 的在线样本尚未在 App 侧复现:实测模拟器设备连续 sendCaptcha 均 200(风险决策按设备计),触发滑块需要换被标记的设备或等风控收紧。**注意:每次 485 后的 App 重试会真发短信,勿刷**。
2. **native 提交端点**(vc 数据接收方):同上,随 1 一起抓。
3. **加解密常量提取**(RSA 公钥/AES 模式/trace 编码 205571、sign 229433):nyuntu VM 派发层逐函数对拍,或真实 485 样本 + 内存 dump。
4. 挑战图 App native 侧解码(是否与 H5 同一公式)。

## 6. 网页端(H5)全链闭合(2026-12-03,cw,动态+静态实锤)

**结论:网页端滑块是纯浏览器闭环,不需要 native、不需要复刻任何密码学。**

### 6.0 谁在拦截:webstatic pceptor.js

- m.dewu.com 各页(wukong H5 包)加载 `https://davstatic.dewu.com/pceptor.js?t=wukong_version_6.4.5`(JS DUN PROTECT,152KB,已解包分析)。
- pceptor 全局劫持 fetch + XHR;被劫持请求的 **HTTP status === 485** 时:
  1) 把 `{type:'fetch'|'xhr', response, handler}` 压进挂起队列;
  2) 从响应体 `JSON.parse(body).data.sessionId` 取 sessionId(响应无挑战数据、无 bgList);
  3) 组 config = `{sessionId, sumei: <数美 dw.getSM()/dwsm>, userId:'', info:{duToken, X-Auth-Token}(从请求头/cookie), success}`(success = 重放原请求或 localStorage isRe=='1' 时 reload);
  4) 加载 `https://davstatic.dewu.com/pyuntu.js` → `window.dewuCap(config)`;
  5) 另挂 `Jockey.on('callVerifyCallback')`:verify 回调 status==200 且 code==1 时执行 success。
- 相关常量:`https://dav.dewu.com/interceptor`、`/webSk`、`/wr`、`/nr`、pyuntu.js、preinforce2.js。

### 6.1 H5 控件 = pyuntu.js(与 App 的 nyuntu.js 同族不同体)

- 同样 JS DUN PROTECT 壳(171KB→VM 派发 660KB),入口同为 `window.dewuCap(config)`,但 config 形态是**顶层字段**:`{sessionId, sumei, userId, info, success(, error, lang)}`,无 data 套层、无 bgList 要求。
- **无 pixJS/webkit 桥**:H5 控件自己发 XHR(同源限制不存在 —— 服务端 CORS 回显任意 origin + credentials:true,127.0.0.1 本地页实测放行)。
- 控件自带头:`appid:h5, bcn:dewu, platform:h5, lang, bcv:1.3.1.20260331, sk:<可空>, shumeiid:<sumei>, userid`;Content-Type application/json。
- 加密与 nyuntu 同构:挑战/提交体 = `{d: <信封>, sign: <32hex>}`(信封 = RSA头 + AES(JSON),sign 为请求体 32hex 签名),全部在控件内完成。

### 6.2 端点清单(全部实测;基址 https://app.dewu.com/api/v1/h5/risk-stone-captcha)

| 端点 | 方法 | 体 | 响应 | 作用 |
|---|---|---|---|---|
| `https://dav.dewu.com/interceptor` | POST | `{url:<页面URL>}` | `{code:200,msg:"{isAnti,isRe,gray559webSkCookie:...}"}` | dewuCap 前置:灰度/放行开关(isRe=1 → 成功后整页 reload,否则重放原请求) |
| `<基址>/captcha/call` | POST | `{d,sign}`(含 sessionId) | 成功 `{success:true,code:1,data:{type,bgList/cect,sw,...}}`;假/过期 session → `{code:0,msg:"请求已过期"}` | **挑战获取**(回答 B1 问 2 的网页形态:挑战图由该响应下发,控件自取) |
| `<基址>/captcha/verify` | POST | `{d,sign}` | 成功 → callVerifyCallback(status 200,code 1) | **提交**(轨迹/截图/信封全在 d 内) |
| `<基址>/sink` | POST | `{d,sign}` | `{code:-1,msg:"校验失败"}`(哑体) | 控件失败上报 |
| `<基址>/report/error` `/report/feedback` | POST | 明文 JSON `{code,sessionID,bcn,platform,bcv,...}` | — | 旁路上报(空体 401「签名认证失败」,未知子路径 404) |

- 动态证据(127.0.0.1 页 + dewuCap({sessionId:'cw-probe...'})):interceptor ×2 → captcha/call(200,请求已过期) → sink → error 回调;头与 CORS 见上。
- 假 sessionId 仍被服务端解码到会话校验层(「请求已过期」而非解析失败),证明信封/签名格式正确。

### 6.3 H5 登录链参考(T1 定性)

- m.dewu.com 登录是 wukong 包内 duLogin 弹窗(`loginDialog.show`),发码端点 **`POST /api/v1/h5/user_core/mapi/users/getCaptcha`**(体 `{sign,typeId:0,mobile,countryCode:'86'}`,注意 H5 是 user_core 不是 app 的 ice),登录端点 `POST /api/v1/h5/user_center/mapi/users/login`。
- 12 位假号 130000000000(前端 11 位正则拦截,绕过客户端校验直发):**70706「手机号码有误」,不发短信** —— 网页端风控 485 触发需被标记的上下文,与 App 侧同结论。
- m.dewu.com/router/user/Login 已不走 H5 路由表:命中 onPageNotFound → evoke 跳 App 引导页;要进 H5 登录用真实路由(如 /router/pages/tabmine/tabmine → 登录/注册)。

### 6.4 catbus 兜底形态(slider-manual.ts,已重写)

485 → 本地页(127.0.0.1)自动弹浏览器 → 页面加载 pyuntu.js、按 pceptor 同形态调 dewuCap({sessionId, sumei:'', userId:'', info:{duToken,X-Auth-Token}(CLI 登录态透传), success}) → 控件自取挑战/渲染/提交 → success 自动 POST /done → CLI 原样重发。保留手动按钮与 App 指引兜底;信封采回桥 /bridge 仅作诊断。
**待活体验证**:真 485 sessionId → call 出挑战 → 拖滑块 → verify 通过 → CLI 重发放行。2026-12-03 线上收紧期(两 guest 身份 sendCaptcha 460),485 未自然出现。

## 5. 环境备忘(复现用)

> 复现 App native 侧需要一台 Android 模拟器(装得物 App)、frida-server 与 frida 客户端。具体的 AVD 路径、端口、设备型号属于本地逆向环境，不在此固定。

- frida-server 的监听端口要避开 App 会杀的默认端口;frida 17 客户端无内建 Java 对象,脚本要 `frida-compile` + `frida-java-bridge` 打包;冷启动需 heif guard(BitmapFactory.decodeByteArray 拦 ftyp),**guard 须在滑块交互前卸载**。
- App 登录页:`am start -n com.shizhuang.duapp/.du_login.LoginContainerActivityV2`(需先过隐私弹窗)。
- 风控 485 是按设备/上下文的服务端决策,正常模拟器设备常不触发(sendCaptcha 直接 200 并真实发短信)。
