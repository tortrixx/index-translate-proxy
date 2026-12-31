# index-translate-proxy

把 [Index-Translate](https://github.com/bilibili/Index-Translate) 的**免费公共 API** 转成浏览器插件
可以直接调用的 **OpenAI 兼容端点**。Vercel Serverless，零依赖，透传 SSE 流式响应。

[![Test](https://github.com/tortrixx/index-translate-proxy/actions/workflows/test.yml/badge.svg)](https://github.com/tortrixx/index-translate-proxy/actions/workflows/test.yml)
![dependencies](https://img.shields.io/badge/dependencies-0-brightgreen)
![license](https://img.shields.io/badge/license-MIT-blue)

[快速开始](#快速开始) • [插件配置](#插件配置) • [API](#api) • [工作原理](#工作原理) • [环境变量](#环境变量) • [限制](#限制) • [开发](#开发)

![状态页](docs/screenshot.png)

## 快速开始

**一键部署**（不需要本地环境）：

[![Deploy with Vercel](https://vercel.com/button)](https://vercel.com/new/clone?repository-url=https://github.com/tortrixx/index-translate-proxy)

点击后登录并授权 Vercel，它会自动在你的账号下建一份仓库副本并完成部署。之后改动副本代码，Vercel 会自动重新部署。

**或者用命令行**：

```bash
git clone https://github.com/tortrixx/index-translate-proxy
cd index-translate-proxy
npx vercel deploy --prod
```

部署完会得到 `https://<项目名>.vercel.app`，直接可用：

```bash
curl https://<项目名>.vercel.app/v1/chat/completions \
  -H 'Content-Type: application/json' \
  -d '{"model":"Index-Translate-35B-A3B","messages":[{"role":"user","content":"请将以下文本翻译为英语，直接输出翻译结果。\n\n今天天气真好。"}]}'
```

> **中国大陆用户**：部分网络直连 `*.vercel.app` 时可能遇到 TLS 连接重置。可绑定自有域名，并从插件所在网络验证。见 [域名配置](DEPLOY.md#3-绑定自定义域名)。

## 插件配置

在 Trancy、沉浸式翻译等插件中选择自定义 OpenAI 兼容服务，并填写以下配置。

| 配置项 | 值 |
| --- | --- |
| 翻译服务 | 自定义 / OpenAI 兼容 |
| 接口地址 API URL | `https://<你的域名>/v1` |
| 模型 Model | `Index-Translate-35B-A3B`（默认，也可指定 `Index-Translate-9B`） |
| API Key | 未设 `PROXY_API_KEY` 时随便填（如 `index`） |

部署后浏览器打开 `https://<你的域名>/`，选择「流式」或「普通」，可单独测试一个模型，或点击「全部测试」依次测试默认模型与降级链中的模型。

「模型自检」按模型保留当前浏览器最近 30 次手动自检的时间、模式、耗时与结果，不保存译文。展开「历史」可查看每次结果。成功率为原模型正常完成的次数除以自检总次数，降级单独标记。普通和流式合并统计，平均耗时包含失败与降级。该数据不覆盖插件调用或其他用户的请求。

## 系统状态

[启用 Redis 统计](DEPLOY.md#启用实际调用统计可选)后，页面按北京时间展示本月和前两个月，每格一天，可按三个月翻页查看最近 12 个自然月。点击、悬停或用方向键选择日期，查看当天调用量、成功、失败、取消和平均耗时。没有历史回填。

- **翻译 API** 按已经发往上游的 `/v1/chat/completions` 请求计数。一次请求通过备用模型成功返回，整体记一次成功，并注明有一次降级。
- **35B、9B、2B** 按实际发起的各次尝试计数。35B 失败、9B 接手成功时各计一次，冷却期间跳过的模型不计。自定义模型仅计入整体。
- 成功要求上游返回 2xx、有非空译文且第一个候选以 `stop` 结束，流式还须收到 `[DONE]`。只统计代理观察到的结果，无法判断译文质量。为限制内存，普通 JSON 或未结束的 SSE 事件超过约 100 万字符时按未确认成功处理，仍按原字节转发。
- 请求按结束日归档。成功率 = 成功次数 ÷（成功次数 + 失败次数），按整个窗口合计。取消单列，不纳入成功率或平均耗时。整体耗时包括降级重试，模型耗时只算该次尝试。
- 每日绿色表示全部成功，黄色表示成功率达到 95% 但有失败，橙色表示大于 0 且低于 95%，红色表示全部失败。灰色表示没有有效样本，空心格为未来日期。没有流量时无法推断服务是否在线。

未配置鉴权的代理会公开所有用户的日汇总，不能区分用户。页面和验收脚本用 `X-Proxy-Self-Check: 1` 排除测试请求，此标记不用于鉴权。统计不保存请求内容、译文、IP 或密钥。写入失败或函数提前终止可能漏记，数据仅供运行观察。

## API

翻译插件使用 OpenAI 格式的 `chat/completions`。

| 端点 | 说明 |
| --- | --- |
| `POST /v1/chat/completions` | 插件主入口 |
| `POST /v1/responses` | 显式转发，支持情况取决于上游 |
| `POST /v1/completions` | 显式转发旧式补全，支持情况取决于上游 |
| `GET /v1/status?page=0` | 实际调用日统计，页码 0–3。未启用时返回 `{"enabled":false}`，读取失败返回 503。沿用代理鉴权 |
| `GET /v1/models` | 模型列表（回退时返回 200，并带 `X-Proxy-Fallback`） |
| `GET /v1` | 代理自身的状态与插件配置（JSON） |

Chat Completions 接受 JSON 对象，要求 `messages` 为非空数组，默认使用 `Index-Translate-35B-A3B`。POST 端点透传上游状态码、错误体和 `Retry-After` 等响应头。上游开始发送前发生超时会返回 504，传输中断则关闭响应。状态页分别显示代理和模型列表状态，翻译是否可用可在「模型自检」中验证。

当请求的是官方通用模型（`Index-Translate-35B-A3B` / `Index-Translate-9B` / `Index-Translate-2B`），且上游在向客户端输出任何字节之前超时、断连、返回 408/429/5xx 时，代理会按 `FALLBACK_MODELS` 顺序自动降级到后续模型。例如 35B 的降级链是 35B → 9B → 2B，9B 是 9B → 2B。响应头 `X-Proxy-Model` 标明实际使用的模型，状态页自检会显示「已降级为 …」。SSE 一旦开始输出就不会重试，避免拼接两个响应；4xx 也不会触发降级。

同一函数实例内，失败过的模型会在 `FALLBACK_COOLDOWN_MS` 内排到降级链末尾，后续请求不再先等它超时。Vercel 新冷启动的实例第一次仍可能先探测原模型。

## 工作原理

代理补齐 CORS（包括预检和代理生成的错误），隔离浏览器的 `Origin`、Cookie 和客户端密钥。Chat Completions 缺省使用 `Index-Translate-35B-A3B`、`temperature=0` 和 `chat_template_kwargs.enable_thinking=false`，保留客户端显式传入的有效参数及完整的 `messages`。上游 SSE 逐块按原字节转发。

显式传入 `"stream": true` 时，代理请求上游返回未压缩的响应，减少 SSE 事件被压缩层攒住的可能。状态页的流式自检分别显示收到首块和首段译文的时间。

转发的 POST 响应通过 `Server-Timing` 提供函数内耗时（毫秒）。`proxy_request` 是开始处理请求到发起（最后一次）上游请求的时间，降级时包含前面的尝试；`upstream_headers` 是最后一次尝试收到上游响应头的时间；`upstream_first_chunk` 是上游响应头到首个响应体数据块的时间（有响应体时提供）。实际使用的模型见 `X-Proxy-Model`。计时从代理处理请求时开始，端到端耗时可在客户端另行测量。

## 环境变量

全部可选，在 Vercel 项目 **Settings → Environment Variables** 配置，改完需 Redeploy：

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `STATUS_ENABLED` | 不设置 | 设为 `1` 启用每日统计，需配置 Redis REST 地址与读写令牌，见 [部署指南](DEPLOY.md#启用实际调用统计可选) |
| `PROXY_API_KEY` | 不设置 | 不设 = 完全开放。设置后必须带 `Authorization: Bearer <key>`，也支持 `?key=` |
| `UPSTREAM_BASE` | 官方免费 API | 可改成自建的 vLLM / SGLang 端点，本服务即成为它的跨域网关 |
| `DEFAULT_MODEL` | `Index-Translate-35B-A3B` | 客户端未指定 `model` 时使用 |
| `FALLBACK_MODELS` | `Index-Translate-35B-A3B,Index-Translate-9B,Index-Translate-2B` | 按质量排序的降级链。请求链上某个模型且上游在输出前失败时，依次尝试其后的模型；设为空字符串关闭自动降级 |
| `FALLBACK_COOLDOWN_MS` | `300000` | 同一函数实例内，刚失败的模型排到降级链末尾的冷却时间；`0` 关闭此优化 |
| `CONNECT_TIMEOUT_MS` | `30000` | 每次尝试从发起上游请求到收到响应头的上限，包含 DNS、建连和 TLS。有降级候选时还会按剩余总预算均分 |
| `IDLE_TIMEOUT_MS` | `55000` | 上游首个响应体数据及后续逐块读取的等待时间 |
| `UPSTREAM_USER_AGENT` | `Index-Translate-Vercel-Proxy/1.0` | 转发用的 User-Agent |

## 限制

- **请求体上限 4,500,000 字节**。Vercel 也会在函数前拦截超限请求，图片翻译遇到 413 时可压缩图片。见 [Vercel Functions 限制](https://vercel.com/docs/functions/limitations)。
- **代理总时限 55 秒**，包含读取请求体、上游连接与传输、处理下游背压，也包含自动降级的各次尝试。`vercel.json` 将函数上限设置为 60 秒，给清理和发送错误留出余量。有多个降级候选时，每次尝试的响应头等待时间会按剩余预算均分（并受 `CONNECT_TIMEOUT_MS` 约束）：例如 35B 超时后，9B 还有约 18 秒。冷却期可避免后续请求重复消耗这段时间。
- 官方上游为免费公共服务，限流或故障时以实际响应为准。

## 开发

项目使用 Node.js 24.x，Vercel 与 CI 均以 `package.json` 为准。

```bash
npm run dev                                          # 本地状态页和代理：http://127.0.0.1:8080
npm run test:offline                                 # 本地 mock 上游与流生命周期测试，CI 使用
npm test                                             # 另外各请求一次官方非流式和流式翻译
PROXY_URL=https://api.example.com node test/live-check.mjs
./scripts/verify-domain.sh api.example.com
```

本地测试复刻路由重写、显式入口和 Vercel 的 JSON body getter。边缘路由、客户端断开传播和自定义域名可在 Vercel Preview 上复验。

## 相关

- **[DEPLOY.md](DEPLOY.md)** — 三种部署方式、自定义域名、故障排查表
- [bilibili/Index-Translate](https://github.com/bilibili/Index-Translate) — 上游项目、模型与官方本地代理

## License

MIT
