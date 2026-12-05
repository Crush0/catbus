# 得物（app 端）

得物（毒 / Poizon）App 6.4.5（Android）。catbus 首个默认端为 `app` 的平台——得物没有 web 端，`-e web` 报 `NOT_IMPLEMENTED`。命令省略 `-e` 时就是 app 端。

| | |
|---|---|
| id / 别名 | `dewu`（别名 `dw`） · 端：app |
| `item` 是 | 商品（目前只有首页商品流） |
| 登录 | 读取大部分免登录（游客）；登录用短信验证码：`catbus dewu auth login --phone <手机号>`；ltk / dhw 签名材料要导入设备一次导出的会话材料：`catbus dewu auth import <session-live.json>` |

## 能做

- 首页商品流（App 首页推荐）：`feed list`，`--limit` / `--cursor` 翻页（游标是服务端的 lastId）
- 登录态：`auth login`、`auth import <session-live.json>`、`auth status`、`auth list` / `use` / `logout`

## 做不到

- 商品详情：`item get` 规划中（上游没有商品详情接口，NOT_IMPLEMENTED）
- 搜索：`item search` 规划中（上游只有搜索 AB 实验配置接口，不是搜索结果）
- 点赞、收藏、评论、私信、发布：上游没有这些接口，未注册
- 游客注册：设备依赖，不做

## auth login

只有短信验证码一种方式。交互终端里一条命令完成；非交互分两步（10 分钟内有效，两步的 `-a` 要相同）：

```bash
catbus dewu auth login --phone <手机号>
catbus dewu auth login --code <验证码>
```

登录只拿到 token，设备材料沿用当前账号的。要同时有登录和 ltk / dhw 材料，先 `auth import`，再对同一个账号 `auth login`。

## auth import

会话材料文件来自设备的一次性导出（frida 采一轮，得物的会话材料是「每会话一次性提取，之后纯算」的模式），包含：

- JWT（`X-Auth-Token`，exp ≈ 1 年，无需刷新）
- `sz_sk`（92 字符，SK 头）、`uuid`（16hex 设备 id）
- ltk 会话材料（`a16`）、dhw 每会话材料（`ks` / `blk128` / `tbl16`）

材料不全时也能用：签名客户端会自动跳过 `ltk` / `dhw` 头（只发 newSign + 静态头），部分接口仍通。

账号已有凭证时：设备 uuid 相同就合并，文件没给的材料保留原值，文件里没有有效的登录 JWT（没有、游客或已过期）时保留现有登录；uuid 不同、又会丢掉现有登录时报 `USAGE`，不覆盖，改用 `-a` 导入到另一个账号。

**风控红线**：文件里的风控头（`sks` / `skc` / `skt` / `adi` / `stoken`）是活会话绑定的一次性材料，跨会话复用会触发 460——导入时被丢弃、请求也不发送。连发请求间隔 ≥1.2 秒（翻页默认 1.5 秒）；`485` = 要求滑块，catbus 不自动过滑块：交互终端给出指引页，在得物 App（同一设备）完成滑块并确认后重发原请求；非交互报 `RISK_CONTROL`。

## 坑

- **商品条目的字段映射是保守的**：上游只返回原始 JSON，商品流有 IP 风控（采集环境之外返回 460），条目字段名没有对拍真值。取不到的字段为 null，精确字段用 `--raw` 看原始响应。
- **460 ≠ 坏了**：`RISK_CONTROL`（rate_limit），按提示降频重试即可。
- 上游是本地私有工程 DewuApis（不在 references/），见 `src/platforms/dewu/UPSTREAM`。
