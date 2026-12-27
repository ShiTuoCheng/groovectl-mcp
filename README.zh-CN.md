# Groovectl MCP

[English](README.md) | **简体中文**

基于 Cloudflare Workers 的通用远程 Discogs MCP Server（Stateless Streamable HTTP + OAuth 2.1），由 `groovectl/core` 驱动，全部能力 100% 基于官方 Discogs API 端点（无任何网页抓取）。一套部署即可同时适配 **Gemini（网页版 & App）**、**Claude（Web / Desktop / Mobile）**、**ChatGPT（网页版 & App）** 以及本地 MCP 客户端。

> 本项目使用 Discogs API，但与 Discogs 无关联，亦未获得其赞助或背书。"Discogs" 是 Zink Media, LLC 的商标。

## 架构概览

核心业务逻辑直接复用 npm 包 **`groovectl`**（`^0.4.0`）导出的纯 Web 标准子路径 **`groovectl/core`**（包含 `DiscogsClient`、各领域 `Service` 与 Zod schemas），所有请求仅访问官方 Discogs API 端点（`https://api.discogs.com`，或你自建的可选干净 IP 中继）。

```text
Gemini / Claude / ChatGPT / 本地 MCP 客户端
          │  Streamable HTTP (POST /mcp) + OAuth 2.1 (PKCE + DCR + Refresh Token)
          ▼
Cloudflare Worker (`groovectl-mcp`)
  ├── /.well-known/oauth-protected-resource/mcp (RFC 9728)
  ├── /.well-known/oauth-authorization-server   (RFC 8414)
  ├── /oauth/register & /oauth/token            (RFC 7591 / OAuth 2.1, KV 存储授权)
  ├── /authorize                                (个人口令确认页，恒定时间校验 + 浏览器绑定 Cookie)
  └── /mcp                                      (无状态 MCP Server: 15 Tools + 3 Prompts + 内置指令)
          │
          └── groovectl/core  ──▶ https://api.discogs.com（100% 官方 API，使用 Worker Secret `DISCOGS_TOKEN`）
```

## 快速开始

### 1. 安装依赖

```bash
pnpm install
```

### 2. 本地开发与验证

```bash
cp .dev.vars.example .dev.vars
# 编辑 .dev.vars，填入你的 DISCOGS_TOKEN 和自定义 MCP_AUTH_PASSPHRASE

pnpm check   # typecheck + lint + format:check + vitest + wrangler dry-run
pnpm dev     # 启动本地服务 http://localhost:8787
```

访问 `http://localhost:8787/health` 可确认服务健康状态。

## 部署到 Cloudflare Workers（免费额度即可）

> 前置条件：首次使用 Cloudflare Workers 的账号需要先打开一次 [Cloudflare Dashboard → Workers & Pages](https://dash.cloudflare.com/?to=/:account/workers/workers-and-pages) 初始化 `workers.dev` 子域名（否则首次部署会提示 `code 10007`）。项目已直接依赖公开 npm 包 `groovectl@^0.4.0`，既可本机运行 `pnpm deploy`，也可直接接入 Cloudflare Workers Builds。

### 第一步：登录 Cloudflare 并创建 `OAUTH_KV`

```bash
pnpm exec wrangler login
pnpm exec wrangler kv namespace create OAUTH_KV
```

建议将 [`wrangler.jsonc`](wrangler.jsonc) 复制为已被 `.gitignore` 忽略的 `wrangler.local.jsonc`，将返回的 KV namespace `id` 填入其中的 `"id": "REPLACE_WITH_YOUR_OAUTH_KV_ID"`，避免把个人资源 ID 提交到公共仓库。

### 第二步：首次部署 Worker

```bash
pnpm deploy:local   # 使用本地 wrangler.local.jsonc（若直接改了 wrangler.jsonc 则运行 pnpm deploy）
```

> 安全说明：在配置 `MCP_AUTH_PASSPHRASE` 之前，`/authorize` 会返回 `503 Server Not Configured`，不会放行任何 OAuth 授权。首次部署用于在 Cloudflare 创建 Worker 实例，随后即可写入 Secrets。

### 第三步：配置 Worker Secrets

```bash
pnpm exec wrangler secret put DISCOGS_TOKEN
pnpm exec wrangler secret put MCP_AUTH_PASSPHRASE
```

- `DISCOGS_TOKEN`：你的 Discogs User Token（可在 Discogs → Settings → Developers 生成）。
- `MCP_AUTH_PASSPHRASE`：你在浏览器 OAuth 授权确认页输入的个人口令（建议 16 位以上随机字符串）。
- 可选：如果你绑定了自定义域名，建议在 `wrangler.jsonc`（或 `wrangler.local.jsonc`）的 `vars` 中固定 `MCP_RESOURCE_URL`（如 `"https://mcp.yourdomain.com/mcp"`）后重新部署（`pnpm deploy` 或 `pnpm deploy:local`）。
- 可选：`DISCOGS_USERNAME` 可显式指定个人 Discogs 用户名以跳过 `/oauth/identity` 查询（未设置时 Worker 会自动解析并在 `OAUTH_KV` 中缓存 24 小时）。

部署成功后会获得类似 `https://groovectl-mcp.<你的子域名>.workers.dev` 的地址，你的远程 MCP 入口即为：

```text
https://groovectl-mcp.<你的子域名>.workers.dev/mcp
```

## 可选：自建干净 IP 出口中继（绕过 Cloudflare 共享 IP 的 Discogs 429）

部分 Cloudflare Workers 共享出口 IP 在访问 `api.discogs.com` 时可能因同节点邻居流量触发上游 HTTP `429`。如需将 Worker 发往 Discogs API 的请求改由自有干净 IP（如家宽主机或独享 VPS）转发，可直接运行仓库内置的零依赖 Node.js（`>= 24`）中继 [`relay/discogs-relay.mjs`](relay/discogs-relay.mjs)：

1. 在本地主机或 VPS 启动中继（默认仅监听 `127.0.0.1:8788`，启动时强制校验 `DISCOGS_PROXY_SECRET` 长度 `>= 16`）：

   ```bash
   DISCOGS_PROXY_SECRET="your_strong_secret_at_least_16_chars" \
     node relay/discogs-relay.mjs
   ```

   本地健康检查：`curl http://127.0.0.1:8788/healthz` 返回 `{"status":"ok","service":"groovectl-discogs-relay"}`。

2. 通过 Cloudflare Tunnel（`cloudflared`）或 HTTPS 反向代理将 `127.0.0.1:8788` 暴露为仅个人使用的 HTTPS 地址（例如 `https://discogs-relay.your-domain.example`）。
   - 如果没有自定义域名，也可以直接使用内置的 Quick Tunnel 守护脚本 [`relay/run-quick-tunnel.mjs`](relay/run-quick-tunnel.mjs)（适合交给 macOS `launchd` 或 Linux `systemd` 常驻托管）：

     ```bash
     node relay/run-quick-tunnel.mjs
     ```

     它会在同进程启动 `127.0.0.1:8788` 中继（自动读取或以 `0600` 权限生成 `~/.config/groovectl-relay/proxy.secret`）、拉起 `cloudflared` Quick Tunnel、等待 `/healthz` 返回 HTTP `200` 后，自动将 `DISCOGS_PROXY_SECRET` 与最新的 `DISCOGS_API_BASE_URL` 同步写入 Cloudflare Worker Secrets。

3. 若采用固定域名与手动配置，请在 Cloudflare Worker 侧配置中继地址与共享密钥：

   ```bash
   pnpm exec wrangler secret put DISCOGS_PROXY_SECRET
   ```

   并在本地未入库的 `wrangler.local.jsonc`（或 Worker 环境变量）中设置：
   - `DISCOGS_API_BASE_URL`（必须为 `https:`，本地调试允许 loopback `http:`；默认仍为 `https://api.discogs.com`）
   - `DISCOGS_USERNAME`（可选，进一步减少 `/oauth/identity` 调用）

> 安全保护：Worker 仅在 `DISCOGS_API_BASE_URL` 指向非默认自定义中继时才附加 `X-Groovectl-Proxy-Secret` 请求头（绝不直接发送给 `api.discogs.com`），且所有错误日志与工具返回均会自动脱敏该密钥。中继仅允许转发至 `https://api.discogs.com`，强制恒定时间密钥校验、禁止协议相对路径与反斜杠（防 SSRF）、限制请求体 `<= 1 MiB`，且剥离 `Cookie` / `cf-*` / `x-forwarded-*` 等代理头。

## 客户端接入指南

在下列任意客户端添加 **Remote MCP Server**，URL 填写 `https://groovectl-mcp.<你的子域名>.workers.dev/mcp`，认证方式选择 **OAuth**（自动通过 `/.well-known/oauth-protected-resource` 完成发现与动态客户端注册）。首次连接会跳转至 `/authorize`，输入你的 `MCP_AUTH_PASSPHRASE` 并点击 **Approve** 即可完成授权并自动续期：

- **ChatGPT（网页版 & App）**：Settings → Connectors / Apps → Add MCP Server → 填入 `/mcp` URL → OAuth 登录。
- **Claude（Web / Desktop / Mobile）**：Settings → Connectors → Add custom connector → 填入 `/mcp` URL → OAuth 授权。
- **Gemini（网页版 & App）**：打开 [gemini.google.com](https://gemini.google.com) → **Settings → Connected Apps → Custom apps → Add a custom app**（或前往 [gemini.google.com/devmode](https://gemini.google.com/devmode) 开发者模式测试），填入 `/mcp` URL 并完成 OAuth 授权；绑定后网页版与 App 均可直接用 `@应用名` 调用（需个人 Google 账号并开启 Gemini Apps Activity）。
- **本地开发调试（MCP Inspector）**：

  ```bash
  npx @modelcontextprotocol/inspector
  ```

  选择 **Streamable HTTP**，输入 `http://localhost:8787/mcp` 或线上 `/mcp` URL。

## 提供的工具与 Prompts

### 只读工具（10 个，均标注 `readOnlyHint: true`）

| 工具名                            | 用途                                                                                                                                                                                                                  |
| --------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `discogs_search`                  | 按关键词、艺人、唱片名、厂牌、目录号（`catno`）、条码（`barcode`）、国家、年份、格式搜索 Discogs                                                                                                                      |
| `discogs_release_get`             | 获取具体发行版本的完整压版信息（格式/克重/折页、厂牌与目录号、制作公司、片芯刻码/条码、曲目、备注、社区 have/want/评分、最低价与在售数）                                                                              |
| `discogs_master_get`              | 获取主版本元数据，并按国家、格式、厂牌、年份筛选/排序所有压版版本（含社区 have/want）                                                                                                                                 |
| `discogs_artist_or_label`         | 查看艺人（Artist）或厂牌（Label）详情及发行目录                                                                                                                                                                       |
| `discogs_collection_read`         | 查看收藏文件夹列表、自定义字段/下拉选项、是否已拥有某发行版本（`contains`）、收藏列表（支持本地关键词筛选）及收藏估值                                                                                                 |
| `discogs_wantlist_read`           | 查看心愿单（支持本地关键词筛选与有界翻页）                                                                                                                                                                            |
| `discogs_user_and_lists`          | 查看用户主页与精选列表（`profile` / `lists` / `list_get`）                                                                                                                                                            |
| `discogs_marketplace_pricing`     | 官方 API 行情：`stats`（最低价、在售数、`blockedFromSale` 与供浏览器手动查看的 `marketplaceUrl`）、`price_suggestions`（各品相参考价）、`fee`（卖家手续费估算）                                                       |
| `discogs_marketplace_browse`      | 官方 API 读取：卖家店铺库存（`inventory`）与按 Listing ID 进行的单件商品核验（`listing_get`）。Discogs 官方 API 不公开按发行版本列出的在售报价列表；请使用 `stats` 返回的 `marketplaceUrl` 在浏览器中手动浏览具体报价 |
| `discogs_marketplace_orders_read` | 查看卖家订单列表、订单详情与订单消息                                                                                                                                                                                  |

### 写入工具（5 个，全部支持 `dryRun: true` 预览）

| 工具名                              | 用途                                                                                                  |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `discogs_release_rating_write`      | 设置（1–5 星）或移除自己的发行版本评分                                                                |
| `discogs_collection_write`          | 添加/更新/移除收藏副本、创建/重命名/删除自定义文件夹（保护系统文件夹 `0` / `1`）、设置自定义字段/备注 |
| `discogs_wantlist_write`            | 添加/更新/移除心愿单条目                                                                              |
| `discogs_marketplace_listing_write` | 创建上架（默认 `Draft`）、合并更新（保留未改动字段，对 `Sold`/`Expired` 强制要求显式状态）、删除上架  |
| `discogs_marketplace_orders_write`  | 更新卖家订单状态/运费，或发送订单消息                                                                 |

### 内置 Prompts（3 个）

- `identify_pressing`：按目录号、条码、片芯刻码与主版本筛选系统化定位具体压版
- `evaluate_market_deal`：结合官方行情统计与各品相参考价评估市场价值，可选通过官方 API 核验指定 Listing ID，并提供直达 `marketplaceUrl` 供浏览器手动查看
- `audit_collection`：巡检收藏文件夹、估值、查重与检索

## 安全与边界说明

- **个人单用户隔离**：所有 `/mcp` 请求均需有效 OAuth 2.1 Bearer Token（按 `discogs:read` / `discogs:write` Scope 鉴权）；授权页使用 `@cloudflare/workers-oauth-provider` 内置单次句柄、`__Host-` 浏览器绑定 Cookie、KV 活跃会话前置校验、单会话 5 次 / 跨会话 15 次防爆破限流（`429`）、严格 CSP（`frame-ancestors 'none'`）、`X-Frame-Options: DENY` 以及 SHA-256 恒定时间口令校验。
- **密钥零泄露**：`DISCOGS_TOKEN`、`MCP_AUTH_PASSPHRASE` 与 `DISCOGS_PROXY_SECRET` 仅存于 Cloudflare Worker Secrets，不入库、不返回客户端，并在错误格式化层自动脱敏（`[REDACTED]`）。
- **100% 官方 Discogs API**：仅调用官方 Discogs API 端点，不包含任何网页抓取。由于 Discogs 官方 API 不公开按发行版本列出的在售报价列表，`discogs_marketplace_pricing`（`stats`）会返回 `marketplaceUrl` 供浏览器手动查看，`discogs_marketplace_browse`（`listing_get`）用于核验指定的 Listing ID。
- **明确边界**：不抓取 Discogs 网页；不执行下单、结账或修改购物车；不自行换算汇率；不保存历史价格；也不运行后台轮询盯盘。

## Groovectl 生态项目

| 仓库                                                                  | 定位                                                                                           |
| --------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| [`groovectl`](https://github.com/ShiTuoCheng/groovectl)               | Discogs CLI 与纯 Web 标准 TypeScript 核心库（`groovectl/core`）                                |
| [`groovectl-mcp`](https://github.com/ShiTuoCheng/groovectl-mcp)       | 基于 Cloudflare Workers 的通用远程 Discogs MCP Server（Streamable HTTP + OAuth 2.1）（本仓库） |
| [`groovectl-skills`](https://github.com/ShiTuoCheng/groovectl-skills) | 让 AI 助手通过自然语言操作 `groovectl` 的 Agent Skill                                          |

## 许可证

基于 [Apache License 2.0](LICENSE) 开源许可发布。
