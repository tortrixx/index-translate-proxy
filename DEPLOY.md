# 部署指南

## 部署到 Vercel

[一键部署](https://vercel.com/new/clone?repository-url=https://github.com/tortrixx/index-translate-proxy)或[导入已有仓库](https://vercel.com/new)，Framework Preset 选 **Other**。项目使用 Node.js 24.x，无需自定义构建命令。只使用翻译时，无需 Redis 或环境变量。

也可以在仓库根目录使用 CLI。更新已有部署时，请确认关联的是原项目，以保留域名和环境配置。

```bash
npx vercel login
npx vercel                # 按提示关联项目并创建预览部署
npx vercel deploy --prod  # 验收后发布到生产
```

`./scripts/deploy.sh` 会在仓库内安装隔离的 CLI 并直接部署到生产。可提供 `VERCEL_TOKEN`，未提供时使用隔离环境的登录凭据，首次使用按提示登录。尚未关联项目时默认关联 `index-translate-proxy`，可用 `VERCEL_PROJECT` 指定。

## 运行配置

在项目的 **Settings → Environment Variables** 选择目标环境，保存后重新部署。以下变量均可选。

| 变量 | 默认值 | 作用 |
| --- | --- | --- |
| `PROXY_API_KEY` | 未设置 | 开启后，API 请求需携带密钥，建议用 `Authorization: Bearer <key>` |
| `UPSTREAM_BASE` | `https://index-translate.bilibili.com/v1` | 上游 API 根地址。使用可信的最终地址，代理不跟随重定向 |
| `UPSTREAM_USER_AGENT` | `Index-Translate-Vercel-Proxy/1.0` | 上游请求的 User-Agent |
| `DEFAULT_MODEL` | `Index-Translate-35B-A3B` | Chat Completions 未指定模型时使用 |
| `FALLBACK_MODELS` | `Index-Translate-35B-A3B,Index-Translate-9B,Index-Translate-2B` | 只对链内的 Chat Completions 模型降级。空字符串关闭降级 |
| `FALLBACK_COOLDOWN_MS` | `300000` | 同一函数实例在冷却期内将失败模型排到候选末尾。设为 `0` 关闭 |
| `CONNECT_TIMEOUT_MS` | `30000` | 每次尝试等待上游响应头的上限（毫秒） |
| `IDLE_TIMEOUT_MS` | `55000` | 等待首块和后续各块的上限（毫秒） |
| `STATUS_ENABLED` | 未设置 | 设为 `1` 开启日统计，需另配 Redis |
| `PROBE_SECRET_SHA256` | 未设置 | 探测触发密钥的 SHA-256 摘要，仅配置在生产环境。需先启用统计 |

首页「插件配置」中的模型来自 `GET /v1` 返回的 `usage.model` 和 `fallback_models`。例如，保持默认降级链并把默认模型改为 9B，插件配置只列出 9B 和 2B。关闭降级后，插件配置只显示默认模型。

**访问权限**　默认允许跨域，未设密钥时 API 和已启用的统计对外开放。代理不向上游转发客户端密钥、Cookie 或 Origin。请勿将密钥写入 URL。启用鉴权后，静态首页无法输入密钥，需通过带密钥的客户端查看统计和测试翻译。Vercel Deployment Protection 独立于代理鉴权。

**请求限制**　请求体最多 4,500,000 字节。Chat Completions 默认补入 `temperature=0` 和 `chat_template_kwargs.enable_thinking=false`，保留显式参数。翻译转发时限 55 秒，包含读取请求、降级、流式传输和等待下游接收。连接和空闲超时接受正整数毫秒，均受总时限限制。多个模型可用时，等待响应头和首块会为后续尝试预留时间。开始输出后不再重试，中途断流不会补发 `[DONE]`。

[`vercel.json`](vercel.json) 将区域设为 `hkg1`，函数上限设为 60 秒，并开启请求取消支持。保留 `api/v1/` 显式入口和 `/v1` 重写规则。

## 启用实际调用统计

1. 在项目的 Storage 中[连接 Upstash Redis](https://vercel.com/docs/redis)。若只需要线上数据，仅连接 **Production**。只用免费额度时，确认选择 **Free**、关闭自动升级及付费附加项，再创建实例。
2. 确认目标环境有同一数据库的 `KV_REST_API_URL` 和 `KV_REST_API_TOKEN`。也可用 `UPSTASH_REDIS_REST_URL` 和 `UPSTASH_REDIS_REST_TOKEN`，配置后优先使用这组。需要 HTTPS REST 地址和读写令牌，不能用只读令牌。密钥仅保存在服务端。
3. 在同一环境设置 `STATUS_ENABLED=1` 并重新部署。确认 `GET /v1/status` 返回 `"enabled":true`，用插件翻译一段文字，稍后刷新首页核对当日 API 和模型计数。验收脚本带有 `X-Proxy-Self-Check: 1`，不会增加计数。此标记可由客户端指定，不用于鉴权。
4. 要关闭统计，移除 `STATUS_ENABLED` 并重新部署。关闭后接口返回 `{"enabled":false}`，已存数据按原期限过期。

### 统计口径

仅记录已尝试调用上游的 `/v1/chat/completions`，按请求结束时的北京时间归档。API 按请求计数，耗时含降级。35B、9B、2B 按实际尝试分别计时计数，自定义模型仅计入 API。最终成功的模型与请求模型不同时，API 另记一次备用模型完成。冷却中的模型可能被跳过，因此备用完成次数和模型失败次数不一定相等。

成功要求上游返回 2xx、首个候选有非空译文且以 `stop` 结束，流式还须收到 `[DONE]`。多个候选交错返回时，只统计 `index: 0` 的内容和结束标记。普通 JSON 或单个 SSE 事件超过约 100 万字符时按失败处理，转发仍继续。统计反映代理观察到的完成情况，无法判断译文质量。

当前页从前两个月的月初显示到北京时间今天，历史页各含三个完整自然月。成功率按所选时段的成功次数除以成功与失败总数计算。取消单列，不参与成功率和平均耗时。日历中绿色为全部成功，黄色为有失败但成功率至少 95%，橙色为有成功但低于 95%，红色为全部失败。

### 存储与额度

Redis 按环境和月份保存每日计数与耗时总和，不存原文、译文、IP 或密钥。每月数据自该月最后一次写入起保留 366 天。没有定时探测或历史回填。

正文逐块发送，代理在结束响应前最多等待 1.8 秒写入统计。此等待可能延迟客户端读到响应结束标记，不计入翻译统计的平均耗时。写入失败不会重试或改写译文，存储故障、连接中断或函数提前终止可能漏记。

按每次[事务](https://upstash.com/docs/redis/features/restapi)含 `MULTI` 和 `EXEC` 估算，一次常规单模型翻译约 7 条命令，读取一页约 5 条，降级会增加用量。公开访问也会消耗额度。请以实例的用量面板和[计费说明](https://upstash.com/docs/redis/overall/billing)为准。

## 启用模型探测

先启用上述 Redis 统计。使用有仓库管理权限的 GitHub CLI 在仓库根目录执行以下命令。生成的随机密钥只写入 GitHub Actions Secret，终端输出摘要。请替换为自己的 HTTPS 域名，不带路径和尾斜杠。

```bash
gh variable set PROBE_URL --body https://api.example.com
secret=$(openssl rand -hex 32)
printf %s "$secret" | gh secret set PROBE_SECRET
printf %s "$secret" | openssl dgst -sha256
unset secret
```

将输出末尾的 64 位小写十六进制摘要填入 Vercel Production 的 `PROBE_SECRET_SHA256` 并重新部署。在 Actions → Model probes 手动运行一次，检查 `GET /v1/probes`。删除仓库变量 `PROBE_URL` 可暂停探测，移除 Vercel 摘要并重新部署可关闭入口。

[工作流](.github/workflows/probe.yml)计划在每小时第 7、37 分钟向 `POST /v1/probes` 发送独立的 Bearer 密钥。服务器按实际开始时间归入半小时时段，同一时段重复触发会跳过。调度可能延迟，时段开始 15 分钟后仍无记录会显示缺测，迟到的记录可在刷新后看到。失败计入探测总数，缺测不计。连续两个时段失败标红。任务成功只表示完成采集或去重。

探测固定依次请求 35B-A3B、9B、2B，使用同一短句和非流式参数，每个最多 15 秒。每天计划 144 次上游请求，无重试，不读写冷却状态或翻译统计。Redis 单独保留 7 天的时间戳、耗时或错误类别，不保存译文。页面只读取最近 48 个时段。

## 绑定自定义域名

如果插件所在网络无法直连 `*.vercel.app`，可在 **Settings → Domains** 添加域名，按项目提示设置 DNS 并等待证书签发。使用 Cloudflare 时可先用 DNS only 排除挑战页的影响。详见 [Vercel 域名配置](https://vercel.com/docs/domains/set-up-custom-domain)。

## 验证部署

将示例域名换成你的域名，`PROXY_URL` 不带 `/v1`。已启用鉴权时，先在本地安全设置同名环境变量 `PROXY_API_KEY`。验收脚本会发起真实的普通、流式和批量 JSON 翻译请求。

```bash
PROXY_URL=https://api.example.com node test/live-check.mjs
```

验收脚本默认期望 35B-A3B。若部署时更改了 `DEFAULT_MODEL`，运行脚本时也要传入相同的完整模型名。普通和流式请求省略 `model` 以验证默认路由，批量请求显式指定该模型。输出会列出每次响应的实际模型，降级到已配置的备用模型也可通过验收。

要同时检查 DNS 和直连 TLS，可改用 `./scripts/verify-domain.sh api.example.com`。它会清除当前脚本进程的代理环境变量，再运行同一套验收。最后按 [README](README.md#接入插件) 配置插件，在实际网页上测试整页翻译。

## 故障排查

| 现象 | 检查方法 |
| --- | --- |
| 返回登录页、401 或 403 | 检查 Vercel 部署保护、代理密钥和域名挑战规则。代理密钥不能代替平台登录 |
| CORS 报错或 404 | 核对插件 Base URL 末尾的 `/v1`、部署中的显式路由与重写规则 |
| 返回 413 | 压缩图片或减小单批请求体 |
| 模型列表正常但翻译失败 | 检查 `X-Proxy-Fallback`，列表可能已回退。检查「模型探测」或运行验收脚本，查看实际响应头 `X-Proxy-Model` |
| 返回 429、504 或 SSE 中断 | 查看 `Retry-After` 及函数日志中的 `code`、`elapsed_ms` 和 `model_fallback`。用 `Server-Timing` 区分最后一次上游请求前、等待响应头、等待首块的耗时 |
| 统计返回 503 或调用未入账 | 检查部署环境、REST 变量配对和剩余额度，查找日志 `status_write_failed`。验收脚本、鉴权失败和请求校验失败都不计入统计 |
