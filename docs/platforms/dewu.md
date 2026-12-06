# 得物（app 端）

得物（毒 / Poizon）App 6.4.5（Android）。catbus 首个默认端为 `app` 的平台——得物没有 web 端，`-e web` 报 `NOT_IMPLEMENTED`。命令省略 `-e` 时就是 app 端。

全部接口由纯 Node 直发（纯算签名 + okhttp 指纹），**不需要模拟器、frida 或本机签名桥**（2026-12-05 定案，见 AGENTS 5.12）。例外是 `auth mint`（可选的设备铸造，见下）。

| | |
|---|---|
| id / 别名 | `dewu`（别名 `dw`） · 端：app |
| `item` 是 | 商品（社区帖子用扩展 resource `post`） |
| 登录 | 大部分读取免登录（游客）；登录用短信验证码：`catbus dewu auth login --phone <手机号>`；签名材料导入设备一次导出的会话材料：`catbus dewu auth import <session-live.json>` |

## 能做

- 首页商品流：`feed list`（`--limit` / `--cursor` 翻页）
- 商品：`item get`、`item search`（`--sort` / `--brand` / `--size` / `--price-min` / `--price-max` / `--service` / `--category`）、`item categories`（搜索筛选面板）、`item related`（相似商品）
- 搜索发现词：`keyword suggest`、`keyword hot`
- 用户：`user get`（me 与其他用户）、`user likes` / `user collects` / `user followers` / `user following`
- 社区帖子：`post get`、`post search`（`--type video|image`）、`post list`
- 评论：`comment list <帖子|商品>`（商品评价加 `--product`）、`comment list`（省略参数 = 我的评论）
- 个人中心：`want list`（我想要的）、`history list`（浏览足迹）
- 账号：`auth login`（短信）、`auth import <session-live.json>`、`auth mint`（可选，铸造全新设备身份）、`auth status`、`auth list` / `use` / `logout`

## 做不到

- 点赞、收藏、关注、评论发布、私信、商品发布：接口存在但属写操作，上游对拍未闭合，未注册
- 游客注册（`getVisitorUserId`）：设备依赖，不做——全新设备身份用 `auth mint`（本地逆向环境）

## auth login

只有短信验证码一种方式。交互终端里一条命令完成；非交互分两步（10 分钟内有效，两步的 `-a` 要相同）：

```bash
catbus dewu auth login --phone <手机号>
catbus dewu auth login --code <验证码>
```

**前置：账号要有设备签名材料（`uuid` + `sz_sk`）**，服务端校验二者绑定——裸游客 401「签名认证失败」。材料来源二选一：`auth import`（设备一次导出）或 `auth mint`（本机铸造）。

登录只拿到 token，设备材料沿用当前账号的。要同时有登录和 ltk / dhw 材料，先 `auth import`，再对同一个账号 `auth login`。

## auth import

会话材料文件来自设备的一次性导出（frida 采一轮，得物的会话材料是「每会话一次性提取，之后纯算」的模式），包含：

- JWT（`X-Auth-Token`，exp ≈ 1 年，无需刷新）
- `sz_sk`（92 字符，SK 头）、`uuid`（16hex 设备 id）
- ltk 会话材料（`a16`）、dhw 每会话材料（`ks` / `blk128` / `tbl16`）

材料不全时也能用：签名客户端会自动跳过 `ltk` / `dhw` 头（只发 newSign + 静态头），部分接口仍通。

账号已有凭证时：设备 uuid 相同就合并，文件没给的材料保留原值，文件里没有有效的登录 JWT（没有、游客或已过期）时保留现有登录；uuid 不同、又会丢掉现有登录时报 `USAGE`，不覆盖，改用 `-a` 导入到另一个账号。

**风控红线**：文件里的风控头（`sks` / `skc` / `skt` / `adi` / `stoken`）是一次性材料，catbus 不发送（2026-12-05 实测这些接口不校验该族，发送反而无益）——导入时被丢弃。连发请求间隔 ≥1.2 秒（翻页默认 1.5 秒）；`485` = 要求滑块，catbus 不自动过滑块：交互终端自动弹出网页版滑块指引页（浏览器里拖一下），完成后重发原请求；非交互报 `RISK_CONTROL`。

## 坑

- **商品条目的字段映射是保守的**：上游只返回原始 JSON，条目字段名没有对拍真值。取不到的字段为 null，精确字段用 `--raw` 看原始响应。
- **460 ≠ 坏了**：`RISK_CONTROL`（rate_limit）。客户端已自动退避重发（约 70 秒四次）；仍 460 说明该账号在该端点被打热，静置半小时级自愈，其它接口不受影响。
- **`item categories` 端点风控较敏感**：连续请求容易吃 460，稍后再试。
- 上游是本地私有工程 DewuApis（不在 references/），接口面与无设备接入的证据链见 `src/platforms/dewu/UPSTREAM`。
