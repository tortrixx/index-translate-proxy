import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { enabled, observeTranslation, readProbes, recordProbes, readStatus, recordTranslation } from './status.js';

// Vercel 曾无法用 catch-all 匹配 /api/v1/chat/completions。保留各端点的显式入口。
const DEFAULT_MODEL = process.env.DEFAULT_MODEL?.trim() || 'Index-Translate-35B-A3B';
// 按质量排序的官方通用模型。请求链上的某个模型时，失败后依次尝试链上后续模型。
// 设为空字符串可完全关闭自动降级。
const MODEL_CHAIN = (process.env.FALLBACK_MODELS ??
  'Index-Translate-35B-A3B,Index-Translate-9B,Index-Translate-2B')
  .split(',')
  .map((value) => value.trim())
  .filter((value, index, all) => value && all.indexOf(value) === index);
const FALLBACK_COOLDOWN_MS = durationFromEnv(process.env.FALLBACK_COOLDOWN_MS, 300_000);
// 函数实例内记录上游刚刚失败过的模型，冷却期内把它排到降级链末尾。
const modelCooldowns = new Map();
const UPSTREAM_BASE = (process.env.UPSTREAM_BASE || 'https://index-translate.bilibili.com/v1').replace(/\/+$/, '');
const PROBE_SECRET_SHA256 = process.env.PROBE_SECRET_SHA256?.trim();
const PROXY_API_KEY = (process.env.PROXY_API_KEY || '').trim();
const UPSTREAM_USER_AGENT = process.env.UPSTREAM_USER_AGENT || 'Index-Translate-Vercel-Proxy/1.0';
const MAX_BODY_BYTES = 4_500_000;
// 在 vercel.json 的 60 秒上限前留出清理和发送错误的余量。
const REQUEST_TIMEOUT_MS = 55_000;
const CONNECT_TIMEOUT_MS = timeoutFromEnv(process.env.CONNECT_TIMEOUT_MS, 30_000);
const IDLE_TIMEOUT_MS = timeoutFromEnv(process.env.IDLE_TIMEOUT_MS, 55_000);

const ROUTES = new Map([
  ['/', 'GET, HEAD, OPTIONS'],
  ['/status', 'GET, OPTIONS'],
  ['/probes', 'GET, POST, OPTIONS'],
  ['/models', 'GET, HEAD, OPTIONS'],
  ['/chat/completions', 'POST, OPTIONS'],
  ['/completions', 'POST, OPTIONS'],
  ['/responses', 'POST, OPTIONS'],
]);

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, HEAD, POST, OPTIONS',
  // Fetch 不允许用通配符代替预检中的 Authorization。
  'Access-Control-Allow-Headers': 'Authorization, Content-Type, X-API-Key, *',
  'Access-Control-Expose-Headers': 'X-Proxy-Fallback, X-Proxy-Model, Retry-After, X-Request-Id, Server-Timing, *',
  'Access-Control-Max-Age': '86400',
};

const FORWARD_RESPONSE_HEADERS = [
  'content-type',
  'retry-after',
  'x-request-id',
  'openai-version',
  'openai-processing-ms',
];

const FALLBACK_MODELS = {
  object: 'list',
  data: [{ id: DEFAULT_MODEL, object: 'model', created: 1727712000, owned_by: 'index-translate' }],
};

class ProxyError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function timeoutFromEnv(value, fallback) {
  const ms = Number(value);
  return Number.isSafeInteger(ms) && ms > 0 ? Math.min(ms, REQUEST_TIMEOUT_MS) : fallback;
}

function durationFromEnv(value, fallback) {
  if (value === undefined || value === '') return fallback;
  const ms = Number(value);
  return Number.isSafeInteger(ms) && ms >= 0 ? ms : fallback;
}

function modelIsCoolingDown(model) {
  return (modelCooldowns.get(model) ?? 0) > Date.now();
}

function markModelFailure(model) {
  if (FALLBACK_COOLDOWN_MS > 0 && MODEL_CHAIN.includes(model)) {
    modelCooldowns.set(model, Date.now() + FALLBACK_COOLDOWN_MS);
  }
}

function isRetryableStatus(status) {
  return status === 408 || status === 429 || status >= 500;
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Length', Buffer.byteLength(body));
  res.end(body);
}

function sendError(res, status, code, message) {
  const type = status < 500 ? 'invalid_request_error' : 'api_error';
  sendJson(res, status, { error: { message, type, code, param: null } });
}

function isAuthorized(req, url) {
  if (!PROXY_API_KEY) return true;
  const auth = req.headers.authorization || '';
  const provided = auth.replace(/^Bearer\s+/i, '').trim() ||
    req.headers['x-api-key']?.trim() ||
    (url.searchParams.get('key') || url.searchParams.get('api_key') || url.searchParams.get('token') || '').trim();
  return provided === PROXY_API_KEY;
}

function bodyTooLarge() {
  return new ProxyError(413, 'request_too_large', `Request body exceeds ${MAX_BODY_BYTES} bytes`);
}

function readRawBody(req, signal) {
  signal.throwIfAborted();
  // Vercel 的旧版 helpers 消费原始流后，可能通过 req.read() 提供已缓冲的 body。
  if (req.readableEnded) return req.read() ?? Buffer.alloc(0);
  return new Promise((resolve, reject) => {
    const chunks = [];
    let bytes = 0;
    const cleanup = () => {
      req.removeListener('data', onData);
      req.removeListener('end', onEnd);
      signal.removeEventListener('abort', onAbort);
    };
    const onAbort = () => {
      cleanup();
      reject(signal.reason);
    };
    const onEnd = () => {
      cleanup();
      resolve(chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, bytes));
    };
    const onData = (chunk) => {
      bytes += Buffer.byteLength(chunk);
      if (bytes > MAX_BODY_BYTES) {
        // 让 HTTP 层发出 413，避免销毁请求流时顺带关闭响应 socket。
        req.pause();
        cleanup();
        reject(bodyTooLarge());
        return;
      }
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    req.on('end', onEnd);
    req.on('data', onData);
  });
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function normalizeChatPayload(payload) {
  if (!Array.isArray(payload.messages) || payload.messages.length === 0) {
    throw new ProxyError(400, 'invalid_messages', 'messages must be a non-empty array');
  }
  const kwargs = payload.chat_template_kwargs;
  if (kwargs != null && !isObject(kwargs)) {
    throw new ProxyError(400, 'invalid_chat_template_kwargs', 'chat_template_kwargs must be an object');
  }
  return {
    ...payload,
    model: payload.model ?? DEFAULT_MODEL,
    temperature: payload.temperature ?? 0,
    chat_template_kwargs: { enable_thinking: false, ...kwargs },
  };
}

async function readPayload(req, upstreamPath, signal) {
  const contentType = req.headers['content-type']?.split(';', 1)[0].trim().toLowerCase();
  if ((contentType !== undefined && !/^application\/(?:json|[\w.+-]+\+json)$/.test(contentType)) ||
      (req.headers['content-encoding'] && req.headers['content-encoding'].toLowerCase() !== 'identity')) {
    throw new ProxyError(415, 'unsupported_media_type', 'Send a JSON request body without content encoding');
  }
  const contentLength = Number(req.headers['content-length']);
  if (contentLength > MAX_BODY_BYTES) throw bodyTooLarge();
  if (contentLength === 0) {
    throw new ProxyError(400, 'empty_body', 'Request body is required');
  }

  let payload;
  try {
    // Vercel 的 JSON getter 可能抛出 statusCode 400。缺少 Content-Type 时直接读流。
    payload = contentType ? req.body : undefined;
  } catch (err) {
    if (err instanceof SyntaxError || err?.statusCode === 400) {
      throw new ProxyError(400, 'invalid_json', 'Malformed JSON request body');
    }
    throw err;
  }
  if (payload === undefined) payload = await readRawBody(req, signal);
  const raw = Buffer.isBuffer(payload) || (typeof payload === 'string' && contentType !== 'application/json');
  if (raw) {
    if (Buffer.byteLength(payload) > MAX_BODY_BYTES) throw bodyTooLarge();
    if (payload.length === 0) throw new ProxyError(400, 'empty_body', 'Request body is required');
    try {
      payload = JSON.parse(payload);
    } catch {
      throw new ProxyError(400, 'invalid_json', 'Malformed JSON request body');
    }
  }
  if (!isObject(payload)) throw new ProxyError(400, 'invalid_body', 'Request body must be a JSON object');
  // 约束客户端请求体大小。补齐默认参数产生的字节不计入此限制。
  if (!raw && Number.isNaN(contentLength) && Buffer.byteLength(JSON.stringify(payload)) > MAX_BODY_BYTES) {
    throw bodyTooLarge();
  }
  return upstreamPath === '/chat/completions' ? normalizeChatPayload(payload) : payload;
}

function modelOrder(requested) {
  const start = MODEL_CHAIN.indexOf(requested);
  if (start === -1) return [requested];
  const ready = [];
  const cooling = [];
  for (const model of MODEL_CHAIN.slice(start)) {
    (modelIsCoolingDown(model) ? cooling : ready).push(model);
  }
  return ready.concat(cooling);
}

function abortAfter(controller, ms, code, message) {
  return setTimeout(() => controller.abort(new ProxyError(504, code, message)), ms);
}

async function fetchUpstream(req, upstreamPath, controller, payload, connectTimeoutMs = CONNECT_TIMEOUT_MS) {
  const body = JSON.stringify(payload);
  const timer = abortAfter(controller, connectTimeoutMs, 'upstream_timeout', 'Timed out waiting for upstream headers');
  try {
    return await fetch(UPSTREAM_BASE + upstreamPath, {
      method: payload ? 'POST' : 'GET',
      headers: {
        Accept: payload ? req.headers.accept || '*/*' : 'application/json',
        'User-Agent': UPSTREAM_USER_AGENT,
        ...(payload && { 'Content-Type': 'application/json' }),
        // 压缩层可能攒住多个 SSE 事件才输出。普通 JSON 响应保留默认压缩协商。
        ...(payload?.stream === true && { 'Accept-Encoding': 'identity' }),
      },
      // 仅序列化实际发出的请求，禁止重定向将正文转交其他地址。
      body,
      redirect: 'error',
      signal: controller.signal,
    });
  } catch (err) {
    controller.signal.throwIfAborted();
    if (err.cause?.code === 'UND_ERR_CONNECT_TIMEOUT') {
      throw new ProxyError(504, 'upstream_timeout', 'Timed out connecting to upstream');
    }
    throw new ProxyError(502, 'upstream_unreachable', 'Failed to reach upstream');
  } finally {
    clearTimeout(timer);
  }
}

// 未读正文的取消确认可能迟迟不返回，不能占用后续模型的时间预算。
function cancelUnread(source) {
  source?.cancel().catch(() => {});
}

async function* readUpstream(body, controller, firstTimeout = IDLE_TIMEOUT_MS) {
  if (!body) return;
  const reader = body.getReader();
  let done = false;
  let first = true;
  try {
    while (!done) {
      controller.signal.throwIfAborted();
      // 只在等待上游数据时计时。下游背压由请求总时限兜底。
      const timer = abortAfter(controller, first ? firstTimeout : IDLE_TIMEOUT_MS, 'upstream_timeout',
        first ? 'Timed out waiting for the first upstream body bytes' : 'Upstream body became idle');
      let chunk;
      try {
        chunk = await reader.read();
        controller.signal.throwIfAborted();
      } catch {
        controller.signal.throwIfAborted();
        throw new ProxyError(502, 'upstream_interrupted', 'Upstream response was interrupted');
      } finally {
        clearTimeout(timer);
      }
      done = chunk.done;
      if (!done) {
        first = false;
        yield chunk.value;
      }
    }
  } finally {
    if (!done) {
      controller.abort();
      cancelUnread(reader);
    }
    reader.releaseLock();
  }
}

async function readModels(upstream, controller) {
  if (!upstream.ok) {
    controller.abort();
    throw new ProxyError(upstream.status, 'upstream_http_error', 'Upstream model list request failed');
  }
  const chunks = [];
  let bytes = 0;
  for await (const chunk of readUpstream(upstream.body, controller)) {
    bytes += chunk.byteLength;
    if (bytes > MAX_BODY_BYTES) throw new ProxyError(502, 'invalid_model_list', 'Upstream model list is too large');
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks, bytes).toString('utf8');
  let list;
  try {
    list = JSON.parse(text);
  } catch {
    throw new ProxyError(502, 'invalid_model_list', 'Upstream model list is not JSON');
  }
  if (!Array.isArray(list?.data) || list.data.length === 0 ||
      !list.data.every((model) => typeof model?.id === 'string' && model.id.trim())) {
    throw new ProxyError(502, 'invalid_model_list', 'Upstream model list has no valid model data');
  }
  return text;
}

function setUpstreamHeaders(upstream, res, timings, model) {
  res.statusCode = upstream.status;
  for (const key of FORWARD_RESPONSE_HEADERS) {
    const value = upstream.headers.get(key);
    if (value !== null) res.setHeader(key, value);
  }
  res.setHeader('Cache-Control', 'no-store, no-transform');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
  res.setHeader('Server-Timing', timings.join(', '));
  // model 来自客户端，只把可安全放入 HTTP 头的 ASCII 名称回填为诊断头。
  if (typeof model === 'string' && /^[\x20-\x7e]{1,200}$/.test(model)) {
    res.setHeader('X-Proxy-Model', model);
  }
  if (/^text\/event-stream(?:;|$)/i.test(upstream.headers.get('content-type') || '')) {
    res.setHeader('X-Accel-Buffering', 'no');
  }
}

async function pipeUpstream(upstream, res, controller, { startedAt, dispatchAt, headersAt, model, observer, firstTimeout }) {
  const timings = [
    `proxy_request;dur=${(dispatchAt - startedAt).toFixed(1)}`,
    `upstream_headers;dur=${(headersAt - dispatchAt).toFixed(1)}`,
  ];
  for await (const chunk of readUpstream(upstream.body, controller, firstTimeout)) {
    controller.signal.throwIfAborted();
    if (res.destroyed || res.writableEnded) return;
    if (!res.headersSent) {
      const firstChunkAt = performance.now();
      timings.push(`upstream_first_chunk;dur=${(firstChunkAt - headersAt).toFixed(1)}`);
      setUpstreamHeaders(upstream, res, timings, model);
    }
    // 原样写入 Uint8Array。首块即发送响应头，无需额外 flush 或复制。
    if (!res.write(chunk)) await once(res, 'drain', { signal: controller.signal });
    observer?.push(chunk);
  }
  controller.signal.throwIfAborted();
  if (res.destroyed || res.writableEnded) return;
  if (!res.headersSent) setUpstreamHeaders(upstream, res, timings, model);
}

async function handleUpstream(req, res, upstreamPath) {
  const controller = new AbortController();
  const startedAt = performance.now();
  const models = upstreamPath === '/models';
  const chat = upstreamPath === '/chat/completions';
  const track = enabled && chat && req.headers['x-proxy-self-check'] !== '1';
  const samples = [];
  let failure;
  let requested;
  let upstreamStatus;
  let readingRequestBody = !models;
  let clientGone = false;
  const onDisconnect = () => {
    if (res.writableFinished) return;
    clientGone = true;
    controller.abort();
  };
  req.on('error', onDisconnect);
  res.once('close', onDisconnect);
  res.on('error', onDisconnect);
  const deadline = abortAfter(controller, REQUEST_TIMEOUT_MS, 'proxy_deadline', 'Proxy request deadline exceeded');

  try {
    if (res.destroyed || req.aborted) {
      onDisconnect();
      return;
    }
    const payload = models ? undefined : await readPayload(req, upstreamPath, controller.signal);
    readingRequestBody = false;
    controller.signal.throwIfAborted();

    requested = payload?.model;
    const attempts = chat ? modelOrder(requested) : [requested];
    for (const [index, model] of attempts.entries()) {
      upstreamStatus = undefined;
      const remainingAttempts = attempts.length - index;
      const body = model === requested ? payload : { ...payload, model };
      const attemptController = new AbortController();
      let sample;
      const forwardAbort = () => attemptController.abort(controller.signal.reason);
      if (controller.signal.aborted) forwardAbort();
      else controller.signal.addEventListener('abort', forwardAbort, { once: true });

      try {
        controller.signal.throwIfAborted();
        const dispatchAt = performance.now();
        if (track) {
          sample = { model, outcome: 'fail', start: dispatchAt };
          samples.push(sample);
        }
        // 有降级候选时均分剩余总预算，避免第一个模型用光全部时间。
        const budget = (REQUEST_TIMEOUT_MS - (dispatchAt - startedAt)) / remainingAttempts;
        const attemptTimeout = Math.max(1, Math.min(CONNECT_TIMEOUT_MS, budget));
        const upstream = await fetchUpstream(req, upstreamPath, attemptController, body, attemptTimeout);
        const headersAt = performance.now();
        upstreamStatus = upstream.status;
        attemptController.signal.throwIfAborted();

        if (models) {
          const list = await readModels(upstream, attemptController);
          controller.signal.throwIfAborted();
          if (res.destroyed || res.writableEnded) return;
          res.statusCode = 200;
          res.setHeader('Content-Type', 'application/json; charset=utf-8');
          res.setHeader('Cache-Control', 'no-store');
          res.end(list);
          return;
        }

        if (chat && isRetryableStatus(upstream.status)) {
          if (remainingAttempts > 1) {
            cancelUnread(upstream.body);
            throw new ProxyError(upstream.status, 'upstream_http_' + upstream.status, 'Retryable upstream status');
          }
          markModelFailure(model);
        }

        const observer = track && upstream.ok ? observeTranslation(body.stream === true) : null;
        // 已收到响应头但迟迟没有正文时，也要给后续模型留出预算。
        const firstTimeout = remainingAttempts > 1
          ? Math.max(1, Math.min(IDLE_TIMEOUT_MS, budget - (headersAt - dispatchAt)))
          : IDLE_TIMEOUT_MS;
        await pipeUpstream(upstream, res, attemptController, {
          startedAt, dispatchAt, headersAt, model, observer, firstTimeout,
        });
        if (observer?.complete() && !res.destroyed) sample.outcome = 'ok';
        if (chat && upstream.ok) modelCooldowns.delete(model);
        break;
      } catch (err) {
        if (clientGone || res.destroyed || res.writableEnded) throw err;
        controller.signal.throwIfAborted();
        // 已知的客户端错误即使读取错误正文失败也不重试。
        const retryable = upstreamStatus >= 400 ? isRetryableStatus(upstreamStatus)
          : err instanceof ProxyError && isRetryableStatus(err.status);
        if (!res.headersSent && remainingAttempts > 1 && retryable) {
          markModelFailure(model);
          console.warn(JSON.stringify({
            event: 'model_fallback',
            path: '/v1' + upstreamPath,
            from: model,
            to: attempts[index + 1],
            reason: err.code,
            elapsed_ms: Math.round(performance.now() - startedAt),
          }));
          continue;
        }
        throw err;
      } finally {
        if (sample) {
          sample.ms = performance.now() - sample.start;
          if (clientGone) sample.outcome = 'cancel';
        }
        controller.signal.removeEventListener('abort', forwardAbort);
      }
    }
  } catch (err) {
    if (clientGone || res.destroyed || res.writableEnded) {
      // Vercel 的 Node handler 在收到取消事件后可能仍需显式结束响应。
      if (!res.destroyed && !res.writableEnded) {
        if (res.headersSent) res.destroy();
        else res.end();
      }
      return;
    }
    const reason = controller.signal.reason;
    let error = reason instanceof ProxyError ? reason : err;
    if (!(error instanceof ProxyError)) error = new ProxyError(500, 'internal_error', 'Proxy request failed');
    if (readingRequestBody && error.code === 'proxy_deadline') {
      error = new ProxyError(408, 'request_body_timeout', 'Timed out reading request body');
    }
    if (models || error.status >= 500) {
      console.warn(JSON.stringify({
        path: '/v1' + upstreamPath,
        status: res.headersSent ? res.statusCode : models ? 200 : error.status,
        code: error.code,
        upstream_status: upstreamStatus,
        elapsed_ms: Math.round(performance.now() - startedAt),
      }));
    }
    if (res.headersSent) {
      // 正常 end() 会写入 HTTP 完整结束标记，掩盖中途断流。
      res.destroy();
    } else if (models) {
      res.setHeader('X-Proxy-Fallback', error.code === 'upstream_http_error' ? `upstream_http_${error.status}` : error.code);
      res.setHeader('Cache-Control', 'no-store');
      sendJson(res, 200, FALLBACK_MODELS);
    } else {
      failure = error;
    }
  } finally {
    clearTimeout(deadline);
    // Vercel 可能在 end() 后暂停实例。正文仍逐块发送，只在结束前等待有时限的统计写入。
    if (samples.length) await recordTranslation(requested, samples, performance.now() - startedAt);
    req.removeListener('error', onDisconnect);
    res.removeListener('close', onDisconnect);
    res.removeListener('error', onDisconnect);
  }
  if (res.destroyed || res.writableEnded) return;
  if (failure) sendError(res, failure.status, failure.code, failure.message);
  else res.end();
}

function publicUpstreamUrl() {
  try {
    const url = new URL(UPSTREAM_BASE);
    return url.origin + url.pathname;
  } catch {
    return undefined;
  }
}

// 固定短句直接请求各模型，不走重试、冷却、降级或日统计。
async function probeModel(model) {
  const start = performance.now();
  const signal = AbortSignal.timeout(15_000);
  try {
    const response = await fetch(UPSTREAM_BASE + '/chat/completions', {
      method: 'POST', redirect: 'error', signal,
      headers: { 'Content-Type': 'application/json', 'User-Agent': UPSTREAM_USER_AGENT },
      body: JSON.stringify(normalizeChatPayload({
        model, stream: false, max_tokens: 64,
        messages: [{ role: 'user', content: '请将以下文本翻译为英语，直接输出翻译结果。\n\n今天天气很好。' }],
      })),
    });
    if (!response.ok) {
      cancelUnread(response.body);
      return 'HTTP ' + response.status;
    }
    const observer = observeTranslation(false, { probe: true });
    if (!response.body) return 'invalid';
    for await (const chunk of response.body) observer.push(chunk);
    return observer.complete() ? Math.round(performance.now() - start) : 'invalid';
  } catch {
    return signal.aborted ? 'timeout' : 'network';
  }
}

export default async function handler(req, res) {
  for (const [key, value] of Object.entries(CORS_HEADERS)) res.setHeader(key, value);
  const method = req.method || 'GET';
  let url;
  try {
    url = new URL(req.url || '/', 'http://localhost');
  } catch {
    return sendError(res, 400, 'invalid_url', 'Invalid request URL');
  }
  const match = url.pathname.match(/^\/(?:api\/)?v1(\/.*)?$/);
  const upstreamPath = match && (match[1]?.replace(/\/{2,}/g, '/').replace(/\/$/, '') || '/');
  const allow = ROUTES.get(upstreamPath);

  if (!allow) return sendError(res, 404, 'not_found', 'Unsupported API path');
  if (method === 'OPTIONS') {
    res.statusCode = 204;
    res.end();
    return;
  }
  if (upstreamPath === '/probes' || upstreamPath === '/status') res.setHeader('Cache-Control', 'no-store');
  if (upstreamPath === '/probes' && method === 'POST') {
    const token = req.headers.authorization?.match(/^Bearer ([a-f0-9]{64})$/)?.[1];
    if (!enabled || !token || createHash('sha256').update(token).digest('hex') !== PROBE_SECRET_SHA256) {
      return sendError(res, 403, 'forbidden', 'Probe trigger denied');
    }
    try {
      return sendJson(res, 200, await recordProbes(probeModel));
    } catch {
      return sendError(res, 503, 'probe_unavailable', 'Probe storage unavailable');
    }
  }
  if (!isAuthorized(req, url)) return sendError(res, 401, 'invalid_api_key', 'Invalid API key for this proxy');
  if (!allow.split(', ').includes(method)) {
    res.setHeader('Allow', allow);
    return sendError(res, 405, 'method_not_allowed', 'Method not allowed for this endpoint');
  }
  if (upstreamPath === '/probes' || upstreamPath === '/status') {
    const probes = upstreamPath === '/probes';
    const page = url.searchParams.get('page') ?? '0';
    if (!probes && !/^[0-3]$/.test(page)) return sendError(res, 400, 'invalid_page', 'Expected page 0–3');
    if (!enabled || (probes && !PROBE_SECRET_SHA256)) return sendJson(res, 200, { enabled: false });
    try {
      const summary = probes ? await readProbes() : await readStatus(Number(page));
      // 仅成功的公开汇总允许边缘缓存。浏览器每次仍向服务器确认。
      if (!PROXY_API_KEY) res.setHeader('Cache-Control', 'public, max-age=0, s-maxage=' + (probes ? 60 : 15));
      return sendJson(res, 200, summary);
    } catch {
      if (probes) return sendError(res, 503, 'probe_unavailable', 'Probe storage unavailable');
      return sendError(res, 503, 'status_unavailable', 'Translation statistics unavailable');
    }
  }
  if (upstreamPath === '/') {
    res.setHeader('Cache-Control', 'no-store');
    return sendJson(res, 200, {
      service: 'index-translate-vercel-proxy',
      status: 'ok',
      upstream: publicUpstreamUrl(),
      auth_required: Boolean(PROXY_API_KEY),
      endpoints: ['/v1/chat/completions', '/v1/completions', '/v1/responses', '/v1/models', '/v1/status', '/v1/probes'],
      fallback_models: MODEL_CHAIN.includes(DEFAULT_MODEL)
        ? MODEL_CHAIN.slice(MODEL_CHAIN.indexOf(DEFAULT_MODEL) + 1)
        : [],
      usage: {
        api_base_url: 'https://<your-domain>/v1',
        model: DEFAULT_MODEL,
        api_key: PROXY_API_KEY ? '<PROXY_API_KEY>' : 'any (not required)',
      },
    });
  }
  return handleUpstream(req, res, upstreamPath);
}
