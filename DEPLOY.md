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

Redis 按环境和月份保存每日计数与耗时总和，不存原文、译文、IP 或密钥。每月数据自该月最后一次写入起保留 366 天。主动探测独立存储，不回填历史。

正文逐块发送，代理在结束响应前最多等待 1.8 秒写入统计。此等待可能延迟客户端读到响应结束标记，不计入翻译统计的平均耗时。写入失败不会重试或改写译文，存储故障、连接中断或函数提前终止可能漏记。

[Upstash Free](https://upstash.com/docs/redis/overall/billing) 每月含 50 万条命令、10 GB 带宽，存储上限为 250 MB。以下按单区域、单环境估算。计费看命令数，不能直接按 HTTP 请求数算。

| 操作 | Redis 命令数 | 说明 |
| --- | ---: | --- |
| 半小时探测一轮 | 2 | 一次 SET NX 占位、一次 SET 保存三个模型结果。同一时段重复触发只执行占位检查，计 1 条 |
| 读取探测图 | 1 | MGET 读 49 个键，返回 48 个时段 |
| 读取翻译统计一页 | 3 | 三个月各一次 HGETALL |
| 常规单模型翻译 | 7 | 请求和模型各两次 HINCRBY、一次 EXPIRE，另计 MULTI、EXEC。每多尝试一个已统计模型增加 2 条，由备用模型成功完成再加 1 条 |

按 31 天、每天 48 轮计算，探测写入共 2,976 条，约占月额度的 0.60%。探测键 7 天过期，通常约 336 个，过期时间从落库起算。每个值是几十字节的 JSON，另有键名和数据库开销。

两项都启用时，首页每次完全回源读取需 4 条命令。未设代理密钥时，成功的公开探测和统计响应分别允许边缘缓存 60 秒和 15 秒。鉴权环境及异常响应不共享缓存。每月 1 万次常规翻译、1 万次首页完全回源，连同定时写入约 112,976 条。未含额外翻页、重复触发、降级或其他应用。

公开访问量没有硬上限。可在 Vercel → Storage → 对应数据库 → Open in Upstash 核对实际套餐和用量。接近上限时，优先检查真实翻译量和页面回源次数，按需限制访问或暂停统计。配额耗尽可能出现缺测或漏记，存储失败不应中断翻译。

## 启用模型探测

先启用上述 Redis 统计。使用有仓库管理权限的 GitHub CLI 在仓库根目录执行以下命令。生成的随机密钥只写入 GitHub Actions Secret，终端输出摘要。请替换为自己的 HTTPS 域名，不带路径和尾斜杠。

```bash
gh variable set PROBE_URL --body https://api.example.com
secret=$(openssl rand -hex 32)
printf %s "$secret" | gh secret set PROBE_SECRET
printf %s "$secret" | openssl dgst -sha256
unset secret
```

将输出末尾的 64 位小写十六进制摘要填入 Vercel Production 的 `PROBE_SECRET_SHA256` 并重新部署。在 Actions → Model probes 手动运行一次，检查 `GET /v1/probes`。删除仓库变量 `PROBE_URL` 可跳过探测和维护，移除 Vercel 摘要并重新部署可关闭入口。停用统计前请先暂停工作流。

[工作流](.github/workflows/probe.yml)计划在每小时第 7、37 分钟向 `POST /v1/probes` 发送独立的 Bearer 密钥。服务器按实际开始时间归入半小时时段，同一时段重复触发会跳过。调度可能延迟，时段开始 15 分钟后仍无记录会显示缺测，迟到的记录可在刷新后看到。失败计入探测总数，缺测不计。连续两个时段失败标红。任务成功只表示完成采集或去重。

探测固定依次请求 35B-A3B、9B、2B，使用同一短句和非流式参数，每个最多 15 秒。每天计划 144 次上游请求，无重试，不读写冷却状态或翻译统计。Redis 单独保留 7 天的时间戳、耗时或错误类别，不保存译文。页面只读取最近 48 个时段。

固定短句探测会检查译文是否为空或截断。探测允许译文前有一个或多个完整的 `<think>…</think>` 块。标签嵌套、缺失配对、出现在正文中，或思考块后没有正文时，首页显示「响应异常」。这项标签检查仅用于探测，不改写插件收到的内容，也不影响翻译统计。

### 调度维护与恢复

[GitHub 定时任务](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#schedule)只从默认分支运行，本项目要求该分支为 `main`。高负载时可能延迟或漏跑。公开仓库连续 60 天无活动时，GitHub 会自动停用定时工作流。

每月 1 日和 15 日 UTC 03:23，独立的 `maintain` 作业调用本工作流的 [enable 接口](https://docs.github.com/en/rest/actions/workflows#enable-a-workflow)预防停用。只有这个作业使用 `actions: write`，不检出代码、不读取探测密钥、不产生提交或翻译。手动运行会同时验证两项作业。GitHub 未承诺对已启用的任务调用 enable 一定重置不活跃计时。已停用的工作流不能自行恢复。

连续缺测时，先查看 Actions → Model probes 的运行记录及失败步骤，区别于上游模型失败。若状态为 `disabled_inactivity`，在仓库目录运行以下命令。不要自动恢复人为暂停的工作流。

```bash
gh workflow enable probe.yml
gh workflow run probe.yml --ref main
gh run list --workflow probe.yml --limit 5
```

确认新一轮写入后，等边缘缓存过期再刷新首页。不会为漏跑的时段补造样本。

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
| 返回 412 或 HTML 错误页 | 确认插件指向自己的代理。直连上游时，扩展的 `Origin` 可能触发 412。若已使用代理，核对部署访问规则和上游响应 |
| 返回 413 | 压缩图片或减小单批请求体 |
| 模型列表正常但翻译失败 | 检查 `X-Proxy-Fallback`，列表可能已回退。检查「模型探测」或运行验收脚本，查看实际响应头 `X-Proxy-Model` |
| 返回 429 或 503 | 按最终响应的 `Retry-After` 安排重试。代理在输出前仍可切换模型，中间响应的等待提示不会传给客户端，也不会改变冷却时间 |
| 返回 504 或 SSE 中断 | 查看函数日志中的 `code`、`elapsed_ms` 和 `model_fallback`。用 `Server-Timing` 区分最后一次上游请求前、等待响应头、等待首块的耗时。已开始输出的请求不会换模型重发 |
| 统计返回 503 或调用未入账 | 检查部署环境、REST 变量配对和剩余额度，查找日志 `status_write_failed`。验收脚本、鉴权失败和请求校验失败都不计入统计 |

判断限流是否跨模型时，按同一请求对照 `model_fallback` 的 `from`、`to`、`reason` 和最终响应的 `X-Proxy-Model`、状态码与等待时间。不要记录请求正文、译文或密钥。每日汇总无法还原单次请求的降级过程。
