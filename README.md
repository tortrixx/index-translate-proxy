# index-translate-proxy

把 [Index-Translate](https://github.com/bilibili/Index-Translate) 公共翻译服务接入 Trancy、沉浸式翻译等支持 OpenAI Chat Completions 的插件。默认使用 **35B-A3B**，支持跨域、SSE 流式响应和自动降级。Node.js 24，零运行时依赖。

[![Deploy with Vercel](https://vercel.com/button)](https://vercel.com/new/clone?repository-url=https://github.com/tortrixx/index-translate-proxy)

## 接入插件

部署后打开项目首页，展开「模型自检」测试一次翻译，再从「插件配置」复制接口地址和所选模型名称。然后在插件中选择自定义 OpenAI 兼容服务，把示例域名换成你的部署域名。

| 配置项 | 填写内容 |
| --- | --- |
| Base URL | `https://api.example.com/v1` |
| Model | `Index-Translate-35B-A3B`（默认）、`Index-Translate-9B` 或 `Index-Translate-2B` |
| API Key | 默认可填 `index`。若设置了 `PROXY_API_KEY`，填写对应密钥 |

默认任何人都能调用代理，待翻译内容会发送给上游。请勿填写其他服务的 API Key。需要限制访问或绑定域名时，参见[部署指南](DEPLOY.md)。

## 查看状态

- **系统状态**需要[启用 Redis 统计](DEPLOY.md#启用实际调用统计)。每格代表北京时间的一天，选择日期可看调用量、成功率和平均耗时。灰色表示没有有效样本。所有用户共用一份汇总，从启用时开始记录。
- **模型自检**可选「普通」或「流式」。每个模型只在当前浏览器保留最近 30 次自检记录，不保存译文。由备用模型完成的自检会标为降级，不算原模型成功。自检不计入系统状态。

例如，35B 超时后 9B 成功返回译文，系统状态会记为 **API 成功 1 次、35B 失败 1 次、9B 成功 1 次**。代理在线或模型列表可读，都不能单独证明翻译可用。

<details>
<summary>查看状态页截图</summary>

![状态页](docs/screenshot.png)

</details>

## 调用 API

```bash
curl https://api.example.com/v1/chat/completions \
  -H 'Content-Type: application/json' \
  -d '{"messages":[{"role":"user","content":"请译成英语，只输出译文：今天天气真好。"}]}'
```

`messages` 必须是非空数组。省略 `model` 时使用默认模型，传入 `"stream": true` 开启 SSE。

默认降级顺序是 35B → 9B → 2B，从指定模型开始。上游连接失败、超时、断连或返回 HTTP 408、429、5xx 时，代理可尝试下一个模型。开始输出后不再重试。查看响应头 `X-Proxy-Model` 可确认实际模型。

| 其他接口 | 用途 |
| --- | --- |
| `GET /v1` | 代理状态和插件配置 |
| `GET /v1/models` | 模型列表。带 `X-Proxy-Fallback` 时使用内置列表 |
| `GET /v1/status?page=0` | 最近 12 个自然月的每日汇总，每页 3 个月，页码 0–3 |
| `POST /v1/responses`、`POST /v1/completions` | 转发给上游，支持情况取决于上游 |

## 本地开发

```bash
npm run dev           # http://127.0.0.1:8080
npm run test:offline  # 本地模拟上游，与 CI 一致
npm test              # 额外请求官方上游，验证普通和流式翻译
```

[环境变量与限制](DEPLOY.md#运行配置) · [部署验收与排错](DEPLOY.md#验证部署) · [MIT 许可](LICENSE)
