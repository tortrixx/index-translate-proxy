# 部署指南

项目使用 Node.js 24.x，支持 Vercel Hobby。部署无需构建步骤或 npm 依赖。

## 1. 部署方式

### 一键部署

[![Deploy with Vercel](https://vercel.com/button)](https://vercel.com/new/clone?repository-url=https://github.com/tortrixx/index-translate-proxy)

Vercel 会创建仓库副本并部署。也可以在 [Vercel](https://vercel.com/new) 导入已有仓库，Framework Preset 选 **Other**。

### Vercel CLI

```bash
git clone https://github.com/tortrixx/index-translate-proxy.git
cd index-translate-proxy
npx vercel login
npx vercel                 # 预览部署；按提示创建或关联项目
npx vercel deploy --prod    # 验收后部署到生产
```

更新已有服务时，先确认当前目录关联的是原项目，以便继续使用现有域名与环境变量。

### 仓库部署脚本

已有项目也可以用 `./scripts/deploy.sh` 直接更新生产环境。脚本在仓库内安装隔离的 CLI，首次运行用 `VERCEL_TOKEN` 授权。没有本地项目关联时，默认关联 `index-translate-proxy`，可通过 `VERCEL_PROJECT` 指定项目。

## 2. 运行配置

- 环境变量均为可选。已有部署可沿用现有值。变量说明见 [README](README.md#环境变量)。
- 默认模型是 `Index-Translate-9B`（上游官方推荐用于交互式翻译/流式接口），仍可在插件或请求里显式指定 `Index-Translate-35B-A3B`。请求官方通用模型而上游在输出前超时、断连或返回 408/429/5xx 时，代理按 `FALLBACK_MODELS` 自动降级（默认 35B → 9B → 2B），响应头 `X-Proxy-Model` 为实际模型。SSE 一旦开始输出就不会重试；4xx 不降级。详见 [README](README.md#api)。
- `vercel.json` 保留香港区域 `hkg1`。需要改区域时可编辑该字段，或移除该字段后在项目设置中选择区域。
- 项目将函数上限设为 60 秒。Vercel Hobby 启用 Fluid Compute 时平台上限为 300 秒，旧版非 Fluid 项目的上限为 60 秒。代理从 handler 开始最多处理 55 秒，给取消上游与结束下游连接预留余量。总时限包括等待模型推理及传输，即使 SSE 持续输出也会在时限到达时结束。见 [Vercel 时长配置](https://vercel.com/docs/functions/configuring-functions/duration)。
- `CONNECT_TIMEOUT_MS` 和 `IDLE_TIMEOUT_MS` 接受正整数毫秒，超出总时限的值按 55 秒处理。请求总时限优先。下游背压期间暂停计算上游空闲时间。
- 已对显式 Node.js 路由启用 `supportsCancellation`。边缘对浏览器断开的传播需通过 Preview 验证。见 [Vercel Node.js 请求取消](https://vercel.com/docs/functions/runtimes/node-js#cancelled-requests)。

## 3. 绑定自定义域名

中国大陆部分网络访问 `*.vercel.app` 时可能遇到连接重置。自定义域名曾改善作者测试网络的可达性，结果随接入网络和时间而变化。

1. 在 Vercel 项目的 **Settings → Domains** 添加 `api.example.com`。
2. 按该项目给出的记录值配置 DNS。若通过 Cloudflare 管理 DNS，可先使用 **DNS only（灰云）** 验证直连，减少代理或挑战页对插件的影响。
3. 等待 Vercel 控制台显示 DNS 验证与证书签发成功，再从插件所在网络运行 `./scripts/verify-domain.sh api.example.com`。

见 [Vercel 自定义域名配置](https://vercel.com/docs/domains/set-up-custom-domain)。

## 4. 验证部署

打开 `https://api.example.com/`，查看代理和模型列表状态，再运行「翻译自检」和「流式自检」。

```bash
curl -i https://api.example.com/v1/models
PROXY_URL=https://api.example.com node test/live-check.mjs
```

如已有可选鉴权配置，验收脚本读取 `PROXY_API_KEY`，`curl` 请求需带同一个 Bearer 密钥。

## 5. 故障排查

| 现象 | 检查方法 |
| --- | --- |
| 插件报 CORS 或深层路径返回 Vercel `404 NOT_FOUND` | 核对插件地址后缀为 `/v1`，检查部署是否包含 `api/v1/chat/completions.js` 和 `vercel.json` 的重写规则。此前 catch-all 部署曾漏掉深层路径 |
| 自定义域名 TLS 握手失败 | 确认控制台的 DNS 和证书状态，再用 `curl -v --noproxy '*' https://api.example.com/v1` 查看直连错误，并在另一网络复测 |
| 返回 `403 Just a moment...` | 检查 Cloudflare 代理与挑战规则，可用 DNS only 复验 |
| 返回上游 412 | 检查上游地址与 Vercel 出口。历史对照中 Cloudflare Workers 的出口曾收到 412 |
| 图片翻译返回 413 | 将请求缩小到 4.5 MB 以内 |
| `/v1/models` 返回 200 且带 `X-Proxy-Fallback` | 当前是内置列表。该响应头区分上游 HTTP 错误、超时、连接失败和列表内容异常 |
| 返回 504 或已开始的 SSE 中途断开 | 查看函数日志中的 `code` 与 `elapsed_ms`。代理生成的 504 包含 `upstream_timeout` 或 `proxy_deadline`。若收到上游 429，检查 `Retry-After`。日志里的 `event: model_fallback` 表示已自动降级，响应头 `X-Proxy-Model` 是实际使用的模型 |
| 35B 翻译持续超时、`/v1/models` 却正常 | 这是上游 `Index-Translate-35B-A3B` 公共服务的故障（如 [Index-Translate#54](https://github.com/bilibili/Index-Translate/issues/54)），不是 Vercel 或代理的问题。代理会降级到 9B；也可在插件里直接改用默认的 `Index-Translate-9B` |
