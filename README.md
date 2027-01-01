# index-translate-proxy

把 [Index-Translate](https://github.com/bilibili/Index-Translate) 公共翻译服务接入 Trancy、沉浸式翻译等支持 OpenAI Chat Completions 的插件。默认使用 **35B-A3B**，支持跨域、SSE 流式响应和自动降级。Node.js 24，零运行时依赖。

[![Deploy with Vercel](https://vercel.com/button)](https://vercel.com/new/clone?repository-url=https://github.com/tortrixx/index-translate-proxy)

## 接入插件

1. [部署代理](DEPLOY.md#部署到-vercel)后打开首页，确认代理在线。若已开启定时探测，可查看各模型最近一次短句翻译的结果。
2. 展开「插件配置」，点击接口地址和模型名称分别复制。出现绿色对勾表示复制成功。
3. 在插件中选择自定义 OpenAI 兼容服务，按下表填写，再打开一篇网页测试翻译。

| 配置项 | 填写内容 |
| --- | --- |
| Base URL | `https://api.example.com/v1` |
| Model | `Index-Translate-35B-A3B`（默认）、`Index-Translate-9B` 或 `Index-Translate-2B` |
| API Key | 默认可填 `index`。若设置了 `PROXY_API_KEY`，填写对应密钥 |

![插件配置示例，点击接口地址或任一模型名称即可复制](docs/plugin-config.png)

请使用自己的部署域名替换 `api.example.com`。默认任何人都能调用代理，待翻译内容会发送给上游。请勿填写其他服务的 API Key。若已[启用密钥](DEPLOY.md#运行配置)，首页无法读取模型配置和监控记录，请在插件中直接填写配置并测试。

<details>
<summary>翻译技术文章时的可选提示词</summary>

若插件支持追加翻译要求，可按需选用下面的句子。保留插件原有的目标语言、变量和输出格式。

> 翻译正文和链接显示文字，原样保留代码、公式、变量名与链接地址。
>
> 保留编号标签、嵌套顺序和占位符，翻译标签内的正文。逐段输出，保持段落顺序和分隔符。

代理不会自动追加提示词或拆分正文。若长文频繁超时，可先在插件中减小每批翻译的文本量。

</details>

## 查看状态

- **模型探测**由 [GitHub Actions 每半小时触发](DEPLOY.md#启用模型探测)。Vercel 逐个直连三个模型，不降级。首页展示最近 24 小时的短句耗时，首轮显示横条，之后显示共用刻度的折线。红点表示失败，空心点表示缺测。点击或用方向键可对比同一轮的结果。刷新页面不会触发翻译。连续缺测时请检查[调度状态](DEPLOY.md#调度维护与恢复)。
- **翻译统计**需要[启用 Redis 统计](DEPLOY.md#启用实际调用统计)。默认显示前两个月和本月截至今天的记录，可按三个月翻页。每格代表北京时间的一天。悬停、轻触或用方向键选择日期，可查看调用量、成功率和平均耗时。灰色表示没有有效样本。所有用户共用一份汇总，从启用时开始记录。公开访问也会消耗 [Redis 额度](DEPLOY.md#存储与额度)。

例如，35B 超时后 9B 成功返回译文，翻译统计会记为 **API 成功 1 次、35B 失败 1 次、9B 成功 1 次**。代理在线或模型列表可读，都不能单独证明翻译可用。

<details>
<summary>查看状态页示例（含模拟探测数据）</summary>

![翻译统计按日展示翻译 API 和三个模型的实际调用结果](docs/screenshot.png)

</details>

## 调用 API

```bash
curl https://api.example.com/v1/chat/completions \
  -H 'Content-Type: application/json' \
  -d '{"messages":[{"role":"user","content":"请译成英语，只输出译文：今天天气真好。"}]}'
```

`messages` 必须是非空数组。省略 `model` 时使用默认模型，传入 `"stream": true` 开启 SSE。

默认降级顺序是 35B → 9B → 2B，从指定模型开始，冷却中的模型排到候选末尾。上游连接失败、超时、断连或返回 HTTP 408、429、5xx 时，代理可尝试下一个模型。开始输出后不再重试。查看响应头 `X-Proxy-Model` 可确认实际模型。

| 其他接口 | 用途 |
| --- | --- |
| `GET /v1` | 代理状态和插件配置 |
| `GET /v1/models` | 模型列表。带 `X-Proxy-Fallback` 时使用内置列表 |
| `GET /v1/probes` | 最近 48 个半小时时段的模型探测结果 |
| `GET /v1/status?page=0` | 最近 12 个自然月的每日汇总，每页 3 个月，页码 0–3 |
| `POST /v1/responses`、`POST /v1/completions` | 转发给上游，支持情况取决于上游 |

## 本地开发

使用 Node.js 24.x，在仓库根目录直接运行以下命令，无需安装依赖。

```bash
npm run dev           # http://127.0.0.1:8080
npm run test:offline  # 本地模拟上游，与 CI 一致
npm test              # 额外请求官方上游，验证普通和流式翻译
```

[环境变量与限制](DEPLOY.md#运行配置) · [部署验收与排错](DEPLOY.md#验证部署) · [MIT 许可](LICENSE)
