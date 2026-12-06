# 得物（app 端）

| | |
|---|---|
| id / 别名 | `dewu`（`dw`） · 端：app（得物没有 web 端，`-e web` 报 NOT_IMPLEMENTED） |
| `item` 是 | 商品（社区帖子用扩展 resource `post`） |
| 登录 | 读取大部分免登录（游客）；短信登录 `catbus dewu auth login --phone <手机号>`，签名材料 `catbus dewu auth import <session-live.json>`（设备一次导出的会话材料，JWT exp ≈ 1 年） |

## 能做

- 首页商品流：`feed list`（`--limit` / `--cursor` 翻页，游标是服务端 lastId）
- 商品搜索：`item search <关键词>`（走本机签名桥；`--sort general|price_asc|price_desc`、`--brand <id|名称>`、`--size 42`、`--price-min/--price-max` 元、`--service has_price`、`--category <frontCategoryId>` 分类频道；销量 / 新品排序未暴露；`--limit` / `--cursor` 翻页）
- 搜索筛选面板：`item categories <关键词>`（输出 Category[]：id 是筛选取值，parent_id 是面板；面板随关键词变化，空时只有价格区间）
- 商品详情：`item get <商品>`（商品 id 或商品页链接；走本机签名桥）
- 相似商品：`item related <商品>`（商品 id 或链接；走本机签名桥；一次取全）
- 搜索发现词：`keyword suggest <前缀>`、`keyword hot`（走本机签名桥；得物没有热度数值）
- 社区帖子：`post get <帖子>`（帖子 id 或 `https://www.dewu.com/trend/<id>`）、`post search <关键词>`（`--type video|image`；纯 Node 直发；搜索只有第一页）、`post list [<用户>]`（用户主页的动态，省略为当前账号，`--limit` / `--cursor` 翻页）
- 评论：`comment list <帖子|商品> [--product]`（帖子评论与商品评价都纯 Node 直发；商品 URL 自动按商品处理，纯 ID 加 `--product`）；`comment list`（省略参数 = 我的评论，走本机签名桥）
- 用户与关系：`user get me`（走本机签名桥，登录态）；`user get <user>`（userId 或主页链接，纯 Node 直发）；`user items <用户>`（用户发布的商品，与 post list 同一实现，翻页）；`user following <用户>` / `user followers <用户>`（关注 / 粉丝列表，纯 Node 直发，翻页）
- 个人中心：`user likes [<用户>]` / `user collects [<用户>]`（赞过 / 收藏的帖子，App 用户主页页签，纯 Node 直发，翻页）；`want list`（想要的商品，走本机签名桥，一次取全）；`history list`（浏览足迹·商品，走本机签名桥，翻页）

## 做不到

- `item media` / `item download` 规划中
- 点赞、关注帖子、私信、发布、删除帖子：上游有写接口，catbus 未注册
- 游客注册：设备依赖，不做
- 帖子搜索翻页：服务端需要 App 会话态，只有第一页
- 足迹的内容 / 活动页签：接口样本为空、形态未定，未接（浏览足迹命令只有商品足迹）

## 参数

- 登录态（auth 命令）：`auth login --phone <手机号>` 发短信验证码，非交互时再单独执行 `auth login --code <验证码>`（10 分钟内，`-a` 与第一步相同；不要重复带 `--phone` 发码）；`auth import <session-live.json>` 导入设备一次导出的会话材料，`auth status` / `auth list` / `auth use` / `auth logout` 管理账号。
- `feed list` 没有 `--kind` 之外的筛选（只有推荐流）。
- `auth import` 的文件是 frida 一轮导出的 `session-live.json`：JWT、sz_sk（92 串）、uuid、ltk 的 a16、dhw 的 ks/blk128/tbl16。材料不全时自动跳过 ltk/dhw 头，部分接口仍通。与账号现有设备 uuid 相同时合并、不覆盖有效登录；uuid 不同且会丢掉登录时报 `USAGE`，换一个 `-a`。

## 坑

- **风控红线**：文件里的风控头（sks/skc/skt/adi/stoken）导入时被丢弃——活会话绑定，跨会话复用触发 460；连发间隔 ≥1.2 秒（翻页 1.5 秒）；`485` = 滑块，交互终端给出指引页，用户在得物 App 里完成后自动重发；非交互报 `RISK_CONTROL`。
- **桥依赖**：`item get` / `item search` / `item categories` / `item related` / `keyword suggest` / `keyword hot` / `user get me` / `want list` / `history list` / `comment list`（省略参数 = 我的评论）走本机签名桥（模拟器 + frida，AGENTS 5.12），桥没起报 `USAGE`；帖子、评论（带参数时）、商品评价、关注 / 粉丝、其他用户、赞过 / 收藏的帖子走纯 Node，不需要桥。
- **条目字段映射保守**：商品流有 IP 风控（460），响应字段没有对拍真值，取不到的字段为 null，精确字段用 `--raw`。
- 会话材料文件含设备凭证（0600 权限由 core 保证），不要分享或提交。
