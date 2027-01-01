import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import http from 'node:http';
import net from 'node:net';
import { createInterface } from 'node:readline';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const SERVER = fileURLToPath(new URL('./local-server.mjs', import.meta.url));
const MODEL = 'Index-Translate-35B-A3B';
const FALLBACK_MODEL = 'Index-Translate-9B';
const messages = [{ role: 'user', content: '请译为英文。\n\n今天天气真好。' }];
const timeout = () => AbortSignal.timeout(5_000);
const translation = { choices: [{ message: { role: 'assistant', content: 'Nice weather.' } }] };
const firstEvent = Buffer.from('data: {"choices":[{"delta":{"content":"译文"}}]}\n\n');
const doneEvent = Buffer.from('data: [DONE]\n\n');

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

async function waitFor(promise) {
  const signal = timeout();
  let onAbort;
  const aborted = new Promise((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([promise, aborted]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

function fetchLocal(url, options) {
  return fetch(url, { signal: timeout(), ...options });
}

function post(base, payload = { messages }, pathname = '/v1/chat/completions', options = {}) {
  return fetchLocal(base + pathname, {
    method: 'POST', body: JSON.stringify(payload), ...options,
    headers: { 'Content-Type': 'application/json', ...options.headers },
  });
}

async function startProxy(t, env) {
  const child = spawn(process.execPath, [SERVER], {
    env: {
      ...process.env,
      DEFAULT_MODEL: '', FALLBACK_MODELS: undefined, FALLBACK_COOLDOWN_MS: '', UPSTREAM_USER_AGENT: '',
      PORT: '0', STATUS_ENABLED: '0', PROBE_SECRET_SHA256: '', PROXY_API_KEY: '', UPSTREAM_BASE: '', PREPARE_BODY: '1',
      CONNECT_TIMEOUT_MS: '900', IDLE_TIMEOUT_MS: '700',
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const closed = once(child, 'close');
  t.after(async () => {
    child.kill();
    await waitFor(closed);
  });

  const log = [];
  const stderr = createInterface({ input: child.stderr });
  stderr.on('line', (line) => log.push(line));
  const stdout = createInterface({ input: child.stdout });
  const [line] = await Promise.race([
    once(stdout, 'line', { signal: timeout() }),
    closed.then(([code]) => { throw new Error(`Proxy exited (${code}): ${log.join('\n')}`); }),
  ]);
  const base = line.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
  assert.ok(base, line);
  return { base };
}

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening', { signal: timeout() });
  return server.address().port;
}

async function startMock(t) {
  let modelReply = (req, res) => res.setHeader('Content-Type', 'application/json')
    .end(JSON.stringify({ object: 'list', data: [{ id: FALLBACK_MODEL }] }));
  const interactions = new Map();
  const server = http.createServer(async (req, res) => {
    if (req.url === '/v1/models') return modelReply(req, res);
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    const response = interactions.get(body.model);
    if (response) return response(req, res, body);
    if (req.url !== '/v1/chat/completions') {
      res.writeHead(404, { 'Content-Type': 'text/plain' }).end('Unsupported upstream endpoint');
      return;
    }
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ ...translation, echo: { body, path: req.url, headers: req.headers } }));
  });
  t.after(async () => {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await waitFor(closed);
  });
  const port = await listen(server);
  return {
    url: `http://127.0.0.1:${port}/v1`,
    setModelReply(fn) { modelReply = fn; },
    respond(model, fn) { interactions.set(model, fn); },
    unrespond(model) { interactions.delete(model); },
  };
}

function watchResponse(upstream, model, start) {
  const received = deferred();
  const closed = deferred();
  upstream.respond(model, (_, res) => {
    res.once('close', () => closed.resolve());
    start(res);
    received.resolve(res);
  });
  return { received: received.promise, closed: closed.promise };
}

let upstream;
let proxy;
let raw;
let auth;
const cleanup = [];
const fixture = { after: (fn) => cleanup.push(fn) };
after(async () => {
  const results = await Promise.allSettled(cleanup.map((close) => close()));
  const errors = results.filter((result) => result.status === 'rejected').map((result) => result.reason);
  if (errors.length) throw new AggregateError(errors, '测试资源清理失败');
});

before(async () => {
  upstream = await startMock(fixture);
  [proxy, raw, auth] = await Promise.all([
    startProxy(fixture, { UPSTREAM_BASE: upstream.url }),
    startProxy(fixture, { UPSTREAM_BASE: upstream.url, PREPARE_BODY: '0' }),
    startProxy(fixture, { UPSTREAM_BASE: upstream.url, PROXY_API_KEY: 'mock-secret' }),
  ]);
});

test('OPTIONS 显式允许 Authorization，且 204 没有响应体或 Content-Length', async () => {
  const res = await fetchLocal(auth.base + '/v1/chat/completions', {
    method: 'OPTIONS',
    headers: {
      Origin: 'chrome-extension://test', 'Access-Control-Request-Method': 'POST',
      'Access-Control-Request-Headers': 'authorization, content-type',
    },
  });
  assert.equal(res.status, 204);
  assert.equal(res.headers.get('access-control-allow-origin'), '*');
  assert.match(res.headers.get('access-control-allow-headers'), /\bAuthorization\b/);
  assert.match(res.headers.get('access-control-allow-methods'), /POST/);
  assert.equal(res.headers.get('content-length'), null);
  assert.equal(await res.text(), '');
});

test('代理状态经重写与原生路径访问，HEAD 无响应体', async () => {
  for (const path of ['/v1', '/api/v1/']) {
    const res = await fetchLocal(proxy.base + path);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('access-control-allow-origin'), '*');
    const data = await res.json();
    assert.equal(data.status, 'ok');
    assert.equal(data.upstream, upstream.url);
    assert.equal(data.usage.model, MODEL);
  }
  const head = await fetchLocal(proxy.base + '/v1', { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), '');
});

test('模型列表从本地上游取得，未标记回退', async () => {
  const res = await fetchLocal(proxy.base + '/v1/models');
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('access-control-allow-origin'), '*');
  assert.equal(res.headers.get('x-proxy-fallback'), null);
  assert.equal((await res.json()).data[0].id, FALLBACK_MODEL);
});

for (const [status, body, reason] of [
  [503, 'Unavailable', 'upstream_http_503'],
  [200, '<html>not JSON</html>', 'invalid_model_list'],
  [200, '{"data":[]}', 'invalid_model_list'],
  [200, '{"data":[null]}', 'invalid_model_list'],
  [200, null, 'upstream_timeout'],
]) {
  test(`模型列表回退原因可诊断 (${reason}, ${body ?? 'body stalled'})`, async () => {
    let upstreamClosed;
    upstream.setModelReply((req, res) => {
      upstreamClosed = once(res, 'close');
      res.writeHead(status, { 'Content-Type': 'application/json' });
      // 503 的响应体故意不结束，验证回退会主动取消它。
      if (body === null || status === 503) res.flushHeaders();
      else res.end(body);
    });
    const res = await fetchLocal(proxy.base + '/v1/models');
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-proxy-fallback'), reason);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.equal((await res.json()).data[0].id, MODEL);
    await waitFor(upstreamClosed);
  });
}

test('未知路径返回 404，已知端点的错误方法返回 405 和对应 Allow', async () => {
  for (const path of ['/v1/whatever', '/junk/v1', '/not-api']) {
    const res = await post(proxy.base, {}, path);
    assert.equal(res.status, 404);
    await res.text();
  }
  for (const [path, method, allow] of [
    ['/v1', 'POST', 'GET, HEAD, OPTIONS'],
    ['/v1/models', 'POST', 'GET, HEAD, OPTIONS'],
    ['/v1/chat/completions', 'GET', 'POST, OPTIONS'],
    ['/v1/chat/completions', 'PUT', 'POST, OPTIONS'],
  ]) {
    const res = await fetchLocal(proxy.base + path, { method });
    assert.equal(res.status, 405);
    assert.equal(res.headers.get('allow'), allow);
    assert.equal((await res.json()).error.code, 'method_not_allowed');
  }
});

test('旧式 Completions 和 Responses 显式路由转发上游状态，不伪造支持', async () => {
  upstream.respond('passthrough', (req, res, body) => {
    res.setHeader('Content-Type', 'application/json').end(JSON.stringify({ path: req.url, body }));
  });
  for (const [path, input] of [
    ['/v1/completions', { prompt: ['hello'] }],
    ['/v1/responses', { input: [{ role: 'user', content: 'hello' }] }],
  ]) {
    const body = { model: 'passthrough', ...input };
    const res = await post(proxy.base, body, path);
    assert.deepEqual(await res.json(), { path, body });
    const unsupported = await post(proxy.base, { model: MODEL, ...input }, path);
    assert.equal(unsupported.status, 404);
    assert.equal(await unsupported.text(), 'Unsupported upstream endpoint');
  }
});

test('预解析、手动读流、JSON 媒体类型与无 Content-Type 保持翻译兼容', async () => {
  for (const [base, contentType] of [
    [proxy.base, 'application/json; charset=utf-8'],
    [raw.base, 'application/json'],
    [proxy.base, 'application/vendor+json'],
    [proxy.base, null],
  ]) {
    const headers = contentType ? { 'Content-Type': contentType } : {};
    const res = await fetchLocal(base + '/v1/chat/completions', {
      method: 'POST', headers, body: Buffer.from(JSON.stringify({ messages })),
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('access-control-allow-origin'), '*');
    assert.match(res.headers.get('content-type'), /application\/json/);
    const data = await res.json();
    assert.equal(data.choices[0].message.content, 'Nice weather.');
    assert.deepEqual(data.echo.body, {
      messages, model: MODEL, temperature: 0, chat_template_kwargs: { enable_thinking: false },
    });
  }
});

test('显式参数、复杂消息和客户端的翻译指令保持不变，隔离浏览器头部', async () => {
  const body = {
    model: 'custom-model', temperature: 0.7, max_tokens: 128,
    chat_template_kwargs: { enable_thinking: true, custom: ['keep'] },
    messages: [
      { role: 'system', content: '客户端自己的翻译指令' },
      { role: 'user', content: [{ type: 'text', text: '你好' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,a' } }] },
    ],
  };
  const res = await post(proxy.base, body, '/api/v1/chat/completions', {
    headers: { Authorization: 'Bearer mock-secret', 'X-Api-Key': 'mock-key', Origin: 'chrome-extension://test', Cookie: 'mock=cookie' },
  });
  const { echo } = await res.json();
  assert.deepEqual(echo.body, body);
  assert.equal(echo.path, '/v1/chat/completions');
  for (const header of ['authorization', 'x-api-key', 'origin', 'cookie']) {
    assert.equal(echo.headers[header], undefined);
  }
  assert.match(echo.headers['user-agent'], /^Index-Translate-Vercel-Proxy\//);
});

for (const [body, type, status, code] of [
  ['{broken', 'application/json', 400, 'invalid_json'],
  ['', 'application/json', 400, 'empty_body'],
  ['null', 'application/json', 400, 'invalid_body'],
  ['[]', 'application/json', 400, 'invalid_body'],
  ['"{}"', 'application/json', 400, 'invalid_body'],
  ['{}', 'application/json', 400, 'invalid_messages'],
  ['{"messages":[]}', 'application/json', 400, 'invalid_messages'],
  ['{"messages":{}}', 'application/json', 400, 'invalid_messages'],
  ['{"messages":[{}],"chat_template_kwargs":[]}', 'application/json', 400, 'invalid_chat_template_kwargs'],
  ['{}', 'text/plain', 415, 'unsupported_media_type'],
]) {
  test(`拒绝异常请求 (${code}: ${body || '空'})`, async () => {
    for (const base of [proxy.base, raw.base]) {
      const res = await fetchLocal(base + '/v1/chat/completions', {
        method: 'POST', headers: { 'Content-Type': type }, body,
      });
      assert.equal(res.status, status);
      assert.equal((await res.json()).error.code, code);
    }
  });
}

test('Content-Length 与 chunked 请求各自在上限处返回 413', async () => {
  const oversized = Buffer.alloc(4_500_001, 0x61);
  for (const [base, chunked] of [[proxy.base, false], [raw.base, false], [raw.base, true]]) {
    const res = await fetchLocal(base + '/v1/chat/completions', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: chunked ? (async function* () {
        yield oversized.subarray(0, 4_500_000);
        yield oversized.subarray(4_500_000);
      })() : oversized,
      duplex: 'half',
    });
    assert.equal(res.status, 413);
    await res.text();
  }
});

test('恰好 4.5 MB 的 JSON 请求可补齐默认参数并转发', async () => {
  const payload = { model: 'boundary', messages: [{ role: 'user', content: '' }] };
  payload.messages[0].content = '译'.repeat((4_500_000 - Buffer.byteLength(JSON.stringify(payload))) / 3);
  let body = JSON.stringify(payload);
  body += ' '.repeat(4_500_000 - Buffer.byteLength(body));
  assert.equal(Buffer.byteLength(body), 4_500_000);
  upstream.respond('boundary', (req, res, data) => {
    res.setHeader('Content-Type', 'application/json').end(JSON.stringify({
      temperature: data.temperature, thinking: data.chat_template_kwargs?.enable_thinking,
      bytes: Buffer.byteLength(data.messages[0].content),
    }));
  });
  const expected = { temperature: 0, thinking: false, bytes: Buffer.byteLength(payload.messages[0].content) };
  for (const [base, chunked] of [[proxy.base, false], [proxy.base, true], [raw.base, false], [raw.base, true]]) {
    const res = await post(base, undefined, undefined, {
      body: chunked ? (async function* () { yield body; })() : body,
      duplex: 'half',
    });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), expected);
  }
});

test('可选鉴权兼容 Bearer、X-API-Key、query key；状态接口也遵守配置', async () => {
  const rejected = await post(auth.base);
  assert.equal(rejected.status, 401);
  assert.equal(rejected.headers.get('access-control-allow-origin'), '*');
  assert.equal((await rejected.json()).error.code, 'invalid_api_key');
  const health = await fetchLocal(auth.base + '/v1');
  assert.equal(health.status, 401);
  await health.text();
  for (const [suffix, headers] of [
    ['', { Authorization: 'Bearer mock-secret' }],
    ['', { 'X-API-Key': 'mock-secret' }],
    ['?key=mock-secret', {}],
  ]) {
    const res = await post(auth.base, { messages }, '/v1/chat/completions' + suffix, { headers });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).echo.path, '/v1/chat/completions');
  }
});

test('不跟随上游重定向发送翻译正文', async () => {
  let redirected = false;
  upstream.respond('redirect', (req, res) => {
    if (req.url === '/v1/target') {
      redirected = true;
      return res.end();
    }
    res.writeHead(307, { Location: '/v1/target' }).end();
  });
  const res = await post(proxy.base, { model: 'redirect', messages });
  assert.equal(res.status, 502);
  assert.equal(redirected, false);
});

test('其他端点的失败不会让翻译请求跳过默认模型', async (t) => {
  upstream.respond(MODEL, (req, res) => res.writeHead(req.url === '/v1/responses' ? 503 : 200).end());
  t.after(() => upstream.unrespond(MODEL));
  const p = await startProxy(t, { UPSTREAM_BASE: upstream.url });
  assert.equal((await post(p.base, { model: MODEL }, '/v1/responses')).status, 503);
  assert.equal((await post(p.base)).headers.get('x-proxy-model'), MODEL);
});

for (const status of [429, 500, 502, 503, 504]) {
  test(`透传上游 HTTP ${status} 和错误详情`, async () => {
    const error = status === 502 ? 'bad gateway' : JSON.stringify({ error: { message: 'upstream', status } });
    const type = status === 502 ? 'text/plain' : 'application/json';
    upstream.respond(`error-${status}`, (req, res) => {
      res.writeHead(status, { 'Content-Type': type, 'Retry-After': '7', 'X-Request-Id': 'upstream-id' }).end(error);
    });
    const res = await post(proxy.base, { model: `error-${status}`, messages });
    assert.equal(res.status, status);
    assert.equal(res.headers.get('content-type'), type);
    assert.equal(res.headers.get('retry-after'), '7');
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.match(res.headers.get('content-security-policy'), /sandbox/);
    assert.match(res.headers.get('cache-control'), /no-store/);
    assert.equal(res.headers.get('x-request-id'), 'upstream-id');
    assert.equal(await res.text(), error);
  });
}

test('上游不返回响应头时，代理以 504 结束并关闭对应请求', async () => {
  const watch = watchResponse(upstream, 'no-headers', () => {});
  const res = await post(proxy.base, { model: 'no-headers', messages });
  assert.equal(res.status, 504);
  assert.match((await res.json()).error.message, /waiting for upstream headers/);
  await waitFor(watch.closed);
});

test('TCP 建连成功但 TLS 握手无响应也受响应头时限约束', async (t) => {
  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  t.after(async () => {
    const closed = once(server, 'close');
    server.close();
    for (const socket of sockets) socket.destroy();
    await waitFor(closed);
  });
  const port = await listen(server);
  const stalled = await startProxy(t, {
    UPSTREAM_BASE: `https://127.0.0.1:${port}/v1`,
    CONNECT_TIMEOUT_MS: '350',
  });
  const res = await post(stalled.base);
  assert.equal(res.status, 504);
  assert.equal((await res.json()).error.code, 'upstream_timeout');
});

test('上游已发头但无首块时，代理仍可返回 504 JSON', async () => {
  const watch = watchResponse(upstream, 'no-body', (res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' }).flushHeaders();
  });
  const res = await post(proxy.base, { model: 'no-body', messages, stream: true });
  assert.equal(res.status, 504);
  assert.match((await res.json()).error.message, /first upstream body bytes/);
  await waitFor(watch.closed);
});

test('上游连通失败返回 502，代理状态仍可用且 models 可回退', async (t) => {
  // 占住端口但在接收连接后立即断开，避免依赖某个固定端口空闲。
  const server = net.createServer((socket) => socket.destroy());
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const disconnected = await startProxy(t, { UPSTREAM_BASE: `http://127.0.0.1:${await listen(server)}/v1` });
  const res = await post(disconnected.base);
  assert.equal(res.status, 502);
  assert.equal((await res.json()).error.code, 'upstream_unreachable');
  const status = await fetchLocal(disconnected.base + '/v1');
  assert.equal((await status.json()).status, 'ok');
  const fallback = await fetchLocal(disconnected.base + '/v1/models');
  assert.equal(fallback.headers.get('x-proxy-fallback'), 'upstream_unreachable');
  assert.equal((await fallback.json()).data[0].id, MODEL);
});

test('分片 SSE 首块增量到达，跨块 UTF-8、同块多事件与 DONE 字节保持原样', async () => {
  const split = firstEvent.indexOf(Buffer.from('译')) + 1;
  const watch = watchResponse(upstream, 'stream', (res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
    res.write(firstEvent.subarray(0, split));
  });
  const res = await post(proxy.base, { model: 'stream', messages, stream: true });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/event-stream/);
  assert.match(res.headers.get('cache-control'), /no-transform/);
  assert.equal(res.headers.get('x-accel-buffering'), 'no');
  const reader = res.body.getReader();
  try {
    const { value } = await reader.read();
    assert.deepEqual(Buffer.from(value), firstEvent.subarray(0, split));
    const peer = await waitFor(watch.received);
    peer.end(Buffer.concat([firstEvent.subarray(split), firstEvent, doneEvent]));
    const chunks = [value];
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      chunks.push(next.value);
    }
    assert.deepEqual(Buffer.concat(chunks), Buffer.concat([firstEvent, firstEvent, doneEvent]));
  } finally {
    reader.releaseLock();
  }
});

for (const failure of ['idle', 'disconnect']) {
  test(`部分 SSE 后上游 ${failure} 会使客户端读流失败，不伪造 DONE/正常 EOF`, async () => {
    const watch = watchResponse(upstream, failure, (res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(firstEvent);
    });
    const res = await post(proxy.base, { model: failure, messages, stream: true });
    assert.equal(res.status, 200);
    const reader = res.body.getReader();
    try {
      assert.deepEqual(Buffer.from((await reader.read()).value), firstEvent);
      if (failure === 'disconnect') (await waitFor(watch.received)).destroy();
      await assert.rejects(reader.read(), (err) => err.name === 'TypeError');
      await waitFor(watch.closed);
    } finally {
      reader.releaseLock();
    }
  });
}

test('客户端取消等待响应头及中途 SSE，只终止各自上游连接', async () => {
  const pending = watchResponse(upstream, 'cancel-pending', () => {});
  const cancelled = watchResponse(upstream, 'cancel-sse', (res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' }).write(firstEvent);
  });
  const survivor = watchResponse(upstream, 'survives', (res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' }).write(firstEvent);
  });
  const a = new AbortController();
  const b = new AbortController();
  const interruptedBeforeHeaders = assert.rejects(
    post(proxy.base, { model: 'cancel-pending', messages }, undefined, { signal: AbortSignal.any([timeout(), a.signal]) }),
    { name: 'AbortError' },
  );
  const [stream, good] = await Promise.all([
    post(proxy.base, { model: 'cancel-sse', messages }, undefined, { signal: AbortSignal.any([timeout(), b.signal]) }),
    post(proxy.base, { model: 'survives', messages }),
    waitFor(pending.received),
  ]);
  assert.equal(stream.status, 200);
  const reader = stream.body.getReader();
  try {
    assert.deepEqual(Buffer.from((await reader.read()).value), firstEvent);
    a.abort();
    b.abort();
    b.abort();
    await interruptedBeforeHeaders;
    await assert.rejects(reader.read(), { name: 'AbortError' });
    await Promise.all([waitFor(pending.closed), waitFor(cancelled.closed)]);
    (await waitFor(survivor.received)).end(doneEvent);
    assert.deepEqual(Buffer.from(await good.arrayBuffer()), Buffer.concat([firstEvent, doneEvent]));
  } finally {
    reader.releaseLock();
  }
});

test('默认模型可经环境变量配置', { timeout: 10_000 }, async (t) => {
  const custom = await startProxy(t, { UPSTREAM_BASE: upstream.url, DEFAULT_MODEL: 'custom-default' });
  const status = await fetchLocal(custom.base + '/v1');
  assert.equal((await status.json()).usage.model, 'custom-default');
  const res = await post(custom.base, { messages });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).echo.body.model, 'custom-default');
});

test('未指定模型时默认使用 35B', async () => {
  assert.equal((await (await fetchLocal(proxy.base + '/v1')).json()).usage.model, MODEL);
  const res = await post(proxy.base, { messages });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).echo.body.model, MODEL);
  assert.equal(res.headers.get('x-proxy-model'), MODEL);
});

test('显式指定 9B 时保留客户端选择', async () => {
  const res = await post(proxy.base, { model: FALLBACK_MODEL, messages });
  assert.equal(res.headers.get('x-proxy-model'), FALLBACK_MODEL);
  assert.equal((await res.json()).echo.body.model, FALLBACK_MODEL);
});

test('模型名不能安全写入响应头时跳过诊断头，不影响代理响应', async () => {
  for (const model of ['中文模型', 'bad\nmodel']) {
    const res = await post(proxy.base, { model, messages });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-proxy-model'), null);
    assert.equal((await res.json()).echo.body.model, model);
  }
});

test('35B 等待响应头超时后降级 9B，并在冷却期内跳过 35B', { timeout: 15_000 }, async (t) => {
  let hits = 0;
  const closed = deferred();
  upstream.respond(MODEL, (req, res) => {
    hits += 1;
    res.once('close', () => closed.resolve());
  });
  t.after(() => upstream.unrespond(MODEL));
  const p = await startProxy(t, {
    UPSTREAM_BASE: upstream.url,
    CONNECT_TIMEOUT_MS: '400',
    FALLBACK_COOLDOWN_MS: '60000',
  });

  const first = await post(p.base, { messages });
  assert.equal(first.status, 200);
  assert.equal(first.headers.get('x-proxy-model'), FALLBACK_MODEL);
  const firstData = await first.json();
  assert.equal(firstData.echo.body.model, FALLBACK_MODEL);
  assert.equal(firstData.echo.body.temperature, 0);
  assert.equal(firstData.echo.body.chat_template_kwargs.enable_thinking, false);
  await waitFor(closed.promise);
  assert.equal(hits, 1);

  const startedAt = Date.now();
  const second = await post(p.base, { model: MODEL, messages });
  assert.equal(second.status, 200);
  assert.equal(second.headers.get('x-proxy-model'), FALLBACK_MODEL);
  await second.text();
  assert.equal(hits, 1, '冷却期内不应再次请求刚失败的模型');
  assert.ok(Date.now() - startedAt < 1_000, '冷却期内应直接使用 9B，不再等待 35B 超时');
});

test('上游 504 在输出前会降级，流式响应的字节与响应头保持原样', { timeout: 15_000 }, async (t) => {
  let primaryHits = 0;
  upstream.respond(MODEL, (req, res) => {
    primaryHits += 1;
    res.writeHead(504, { 'Content-Type': 'text/html' }).end('<html>504</html>');
  });
  upstream.respond(FALLBACK_MODEL, (req, res) => {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'X-Request-Id': 'fallback-request',
    }).end(Buffer.concat([firstEvent, doneEvent]));
  });
  t.after(() => {
    upstream.unrespond(MODEL);
    upstream.unrespond(FALLBACK_MODEL);
  });
  const p = await startProxy(t, { UPSTREAM_BASE: upstream.url });

  const res = await post(p.base, { model: MODEL, messages, stream: true });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/event-stream/);
  assert.equal(res.headers.get('x-proxy-model'), FALLBACK_MODEL);
  assert.equal(res.headers.get('x-request-id'), 'fallback-request');
  assert.deepEqual(Buffer.from(await res.arrayBuffer()), Buffer.concat([firstEvent, doneEvent]));
  assert.equal(primaryHits, 1);
});

test('降级链会继续尝试 2B，响应头标明实际使用的模型', { timeout: 15_000 }, async (t) => {
  for (const model of [MODEL, FALLBACK_MODEL]) {
    upstream.respond(model, (req, res) => res.writeHead(503, { 'Content-Type': 'text/plain' }).end('down'));
  }
  t.after(() => {
    upstream.unrespond(MODEL);
    upstream.unrespond(FALLBACK_MODEL);
  });
  const p = await startProxy(t, { UPSTREAM_BASE: upstream.url });

  const res = await post(p.base, { model: MODEL, messages });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('x-proxy-model'), 'Index-Translate-2B');
  assert.equal((await res.json()).echo.body.model, 'Index-Translate-2B');
});

test('上游 400 不触发降级', { timeout: 10_000 }, async (t) => {
  let hits = 0;
  upstream.respond(MODEL, (req, res) => {
    hits += 1;
    res.writeHead(400, { 'Content-Type': 'application/json' }).end('{"error":{"message":"bad request"}}');
  });
  t.after(() => upstream.unrespond(MODEL));
  const p = await startProxy(t, { UPSTREAM_BASE: upstream.url });

  const res = await post(p.base, { model: MODEL, messages });
  assert.equal(res.status, 400);
  assert.equal(res.headers.get('x-proxy-model'), MODEL);
  assert.equal(await res.text(), '{"error":{"message":"bad request"}}');
  assert.equal(hits, 1);
});

test('SSE 已开始输出后不再降级重试', { timeout: 15_000 }, async (t) => {
  let fallbackHits = 0;
  upstream.respond(MODEL, (req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' }).write(firstEvent);
  });
  upstream.respond(FALLBACK_MODEL, (req, res) => {
    fallbackHits += 1;
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' }).end(doneEvent);
  });
  t.after(() => {
    upstream.unrespond(MODEL);
    upstream.unrespond(FALLBACK_MODEL);
  });
  const p = await startProxy(t, { UPSTREAM_BASE: upstream.url });

  const res = await post(p.base, { model: MODEL, messages, stream: true });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('x-proxy-model'), MODEL);
  const reader = res.body.getReader();
  try {
    assert.deepEqual(Buffer.from((await reader.read()).value), firstEvent);
    await assert.rejects(reader.read(), (err) => err.name === 'TypeError');
  } finally {
    reader.releaseLock();
  }
  assert.equal(fallbackHits, 0);
});

test('官方上游非流式翻译', { skip: process.env.SKIP_UPSTREAM === '1', timeout: 40_000 }, async (t) => {
  const live = await startProxy(t, { CONNECT_TIMEOUT_MS: '30000', IDLE_TIMEOUT_MS: '55000' });
  const res = await post(live.base, { messages, max_tokens: 128 }, undefined, { signal: AbortSignal.timeout(35_000) });
  assert.equal(res.status, 200);
  assert.match((await res.json()).choices[0].message.content, /weather/i);
});

test('官方上游 SSE 翻译', { skip: process.env.SKIP_UPSTREAM === '1', timeout: 40_000 }, async (t) => {
  const live = await startProxy(t, { CONNECT_TIMEOUT_MS: '30000', IDLE_TIMEOUT_MS: '55000' });
  const res = await post(live.base, { messages, max_tokens: 128, stream: true }, undefined, { signal: AbortSignal.timeout(35_000) });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/event-stream/);
  const lines = (await res.text()).split(/\r?\n/).filter((line) => line.startsWith('data: '));
  assert.equal(lines.pop(), 'data: [DONE]');
  assert.match(lines.map((line) => JSON.parse(line.slice(6)).choices[0]?.delta?.content ?? '').join(''), /weather/i);
});

test('统计未开启、鉴权和日期窗口边界', async () => {
  assert.deepEqual(await (await fetchLocal(proxy.base + '/v1/status')).json(), { enabled: false });
  assert.equal((await fetchLocal(auth.base + '/api/v1/status')).status, 401);
  assert.equal((await fetchLocal(proxy.base + '/v1/status?page=4')).status, 400);
  assert.equal((await post(proxy.base, {}, '/v1/status')).status, 405);
});

test('北京时间换日，分片 SSE、截断和空译文的计数判定', async () => {
  const { beijingDay, observeTranslation } = await import('../lib/status.js');
  assert.equal(beijingDay(Date.parse('2026-12-31T15:59:59Z')), '2026-12-31');
  assert.equal(beijingDay(Date.parse('2026-12-31T16:00:00Z')), '2027-01-01');
  const stop = 'data: {"choices":[{"finish_reason":"stop"}]}\r\n\r\n';
  const valid = firstEvent + stop + doneEvent;
  const primary = 'data: {"choices":[{"index":0,"delta":{"content":"yes"}}]}\n\n';
  const otherStop = 'data: {"choices":[{"index":1,"finish_reason":"stop"}]}\n\n';
  const mixed = 'data: {"choices":[{"index":1,"finish_reason":"length"},{"index":0,"finish_reason":"stop"}]}\n\n';
  const oversized = Buffer.from(':' + 'x'.repeat(1_048_576) + '\n\n' + valid);
  for (const split of [0, 1_048_577]) {
    const observer = observeTranslation(true);
    observer.push(oversized.subarray(0, split));
    observer.push(oversized.subarray(split));
    assert.equal(observer.complete(), false);
  }
  for (const [body, expected] of [
    [valid, true], [firstEvent + stop, false], [firstEvent + doneEvent, false],
    [primary + otherStop + doneEvent, false], [primary + mixed + doneEvent, true],
    [stop + doneEvent, false], [valid.replace('stop', 'length'), false],
    ['data: {"error":{}}\n\n' + valid, false], ['data: broken\n\n' + valid, false],
  ]) {
    const check = observeTranslation(true);
    for (const byte of Buffer.from(body)) check.push(Uint8Array.of(byte));
    assert.equal(check.complete(), expected, body);
  }
  for (const [body, expected] of [
    ['{"choices":[{"message":{"content":"yes"},"finish_reason":"stop"}]}', true],
    ['{"choices":[{"message":{"content":"<think>标签示例</think>"},"finish_reason":"stop"}]}', true],
    ['{"choices":[{"message":{"content":"  "},"finish_reason":"stop"}]}', false],
    ['{"choices":[{"message":{"content":"yes"},"finish_reason":"length"}]}', false],
    ['invalid', false],
  ]) {
    const check = observeTranslation(false);
    check.push(Buffer.from(body));
    assert.equal(check.complete(), expected, body);
  }
});

test('固定探测只接受完整的前置思考块和非空正文', async () => {
  const { observeTranslation } = await import('../lib/status.js');
  for (const [content, expected] of [
    ['\u200b', false],
    ['<think>分析</think>\u200b\u200d ', false],
    ['<THINK>分析</THINK>', false],
    ['<Think>分析</THINK> Nice weather.', true],
    ['<think>a<think>b</think>unfinished', false],
    ['</think>weather', false],
    ['<think>a</think>\n<think>b</think> ', false],
    [' <think>a</think>\n<think>b</think> Nice weather.', true],
  ]) {
    const check = observeTranslation(false, { probe: true });
    check.push(Buffer.from(JSON.stringify({ choices: [{ message: { content }, finish_reason: 'stop' }] })));
    assert.equal(check.complete(), expected, content);
  }
});

test('真实调用按请求和尝试计数，排除自检，存储异常不影响转发', { timeout: 15_000 }, async (t) => {
  const writes = [];
  let broken = false;
  let holdWrite;
  const store = http.createServer(async (req, res) => {
    assert.equal(req.headers.authorization, 'Bearer local-only');
    let body = '';
    for await (const chunk of req) body += chunk;
    const commands = JSON.parse(body);
    assert.equal(req.url, commands[0][0] === 'HGETALL' ? '/pipeline' : '/multi-exec');
    if (broken) return res.writeHead(500).end('private datastore details');
    if (commands[0][0] === 'HGETALL') {
      assert.equal(commands.length, 3);
      const result = ['01:api:ok', '4', '01:api:fail', '1', '01:9B:ms', '420', '01:api:other', '123'];
      return res.end(JSON.stringify([{ result }, { result: [] }, { result: [] }]));
    }
    writes.push(commands);
    if (holdWrite) await waitFor(holdWrite.promise);
    res.end(JSON.stringify(commands.map(() => ({ result: 1 }))));
  });
  const port = await listen(store);
  t.after(() => { store.close(); store.closeAllConnections(); });
  const p = await startProxy(t, {
    UPSTREAM_BASE: upstream.url, STATUS_ENABLED: '1', FALLBACK_COOLDOWN_MS: '60000',
    UPSTASH_REDIS_REST_URL: 'http://127.0.0.1:' + port, UPSTASH_REDIS_REST_TOKEN: 'local-only', VERCEL: '',
  });
  const page = await fetchLocal(p.base + '/v1/status?page=1');
  assert.match(page.headers.get('cache-control'), /s-maxage=15/);
  const status = await page.json();
  assert.equal(status.enabled, true);
  assert.deepEqual(status.series[0].days[status.months[0] + '-01'], { ok: 4, fail: 1 });
  assert.deepEqual(status.series[2].days[status.months[0] + '-01'], { ms: 420 });
  const data = { choices: [{ message: { content: 'private translation' }, finish_reason: 'stop' }] };
  upstream.respond(MODEL, (_, res) => res.writeHead(429, { 'Retry-After': '30' }).end());
  upstream.respond(FALLBACK_MODEL, (_, res) => res.end(JSON.stringify(data)));
  t.after(() => {
    upstream.unrespond(MODEL);
    upstream.unrespond(FALLBACK_MODEL);
  });
  async function nextWrite() {
    const signal = timeout();
    while (!writes.length) {
      signal.throwIfAborted();
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    const commands = writes.shift();
    assert.deepEqual(commands.at(-1), ['EXPIRE', commands[0][1], 366 * 86400]);
    return commands.slice(0, -1).map(([op, key, field, n]) => {
      assert.equal(op, 'HINCRBY');
      assert.match(key, /^index-translate:v1:[\w-]+:\d{4}-\d\d$/);
      assert.ok(Number.isInteger(n) && n >= 0);
      return field.slice(3);
    });
  }
  await (await post(p.base, { messages, model: FALLBACK_MODEL }, undefined, {
    headers: { 'X-Proxy-Self-Check': '1' },
  })).text();
  await (await post(p.base, { messages: [] })).text();
  // 正文可即时读取，但不能在 Redis 确认前结束响应，否则云函数可能提前暂停。
  holdWrite = deferred();
  const recovered = await post(p.base);
  assert.equal(recovered.headers.get('retry-after'), null);
  assert.equal(recovered.headers.get('x-proxy-model'), FALLBACK_MODEL);
  const reader = recovered.body.getReader();
  const bytes = Buffer.from(JSON.stringify(data));
  const chunks = [];
  let received = 0;
  while (received < bytes.length) {
    const { value } = await reader.read();
    chunks.push(value);
    received += value.length;
  }
  assert.deepEqual(Buffer.concat(chunks), bytes);
  assert.deepEqual(await nextWrite(), ['api:ok', 'api:ms', 'api:fallback', '35B:fail', '35B:ms', '9B:ok', '9B:ms']);
  const end = reader.read();
  try {
    assert.equal(await Promise.race([end, new Promise(resolve => setTimeout(resolve, 50, 'pending'))]), 'pending');
  } finally {
    holdWrite.resolve();
    holdWrite = undefined;
  }
  assert.equal((await end).done, true);
  // 冷却期间跳过的 35B 不应额外记一次失败。
  assert.deepEqual(await (await post(p.base)).json(), data);
  assert.deepEqual(await nextWrite(), ['api:ok', 'api:ms', 'api:fallback', '9B:ok', '9B:ms']);
  upstream.respond(FALLBACK_MODEL, (_, res) => res.writeHead(200, { 'Content-Type': 'text/event-stream' }).end(firstEvent));
  const sse = await post(p.base, { messages, stream: true, model: FALLBACK_MODEL });
  assert.deepEqual(Buffer.from(await sse.arrayBuffer()), firstEvent);
  assert.deepEqual(await nextWrite(), ['api:fail', 'api:ms', '9B:fail', '9B:ms']);
  const stream = watchResponse(upstream, FALLBACK_MODEL, res => res.write(firstEvent));
  const cancelled = await post(p.base, { messages, stream: true, model: FALLBACK_MODEL });
  await cancelled.body.cancel();
  await waitFor(stream.closed);
  assert.deepEqual(await nextWrite(), ['api:cancel', '9B:cancel']);
  broken = true;
  upstream.respond(FALLBACK_MODEL, (_, res) => res.end(JSON.stringify(data)));
  assert.deepEqual(await (await post(p.base)).json(), data);
  const failed = await fetchLocal(p.base + '/v1/status');
  assert.equal(failed.status, 503);
  assert.equal(failed.headers.get('cache-control'), 'no-store');
  assert.doesNotMatch(await failed.text(), /private datastore|local-only/);
});

test('探测独立鉴权、同一时段去重，逐模型直连且不写翻译统计', async t => {
  const { createHash } = await import('node:crypto');
  const token = 'a'.repeat(64);
  const headers = { Authorization: 'Bearer ' + token };
  const records = new Map();
  let rejectSave = false;
  const calls = [];
  const store = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    assert.equal(req.url, '/pipeline');
    const [[cmd, key, ...args]] = JSON.parse(raw);
    let result;
    if (cmd === 'MGET') {
      assert.equal(args.length, 48);
      result = [key, ...args].map(k => records.get(k) ?? null);
    } else {
      assert.equal(cmd, 'SET');
      assert.match(key, /:probe:\d+$/);
      const [value, ...opts] = args;
      if (value === 'pending') assert.deepEqual(opts, ['NX', 'EX', 90]);
      else assert.deepEqual(opts, ['EX', 604800]);
      result = (opts.includes('NX') ? records.has(key) : rejectSave) ? null : 'OK';
      if (result) records.set(key, value);
    }
    res.end(JSON.stringify([{ result }]));
  });
  const port = await listen(store);
  t.after(() => { store.close(); store.closeAllConnections(); });
  const mock = await startMock(t);
  const names = [MODEL, FALLBACK_MODEL, 'Index-Translate-2B'];
  for (const name of names) mock.respond(name, (req, res, body) => {
    calls.push(body.model);
    assert.equal(req.headers.authorization, undefined);
    assert.equal(body.stream, false);
    assert.equal(body.temperature, 0);
    assert.equal(body.chat_template_kwargs.enable_thinking, false);
    if (name === MODEL) return res.writeHead(503).end();
    if (name === FALLBACK_MODEL) return res.end(JSON.stringify(translation));
    res.end(JSON.stringify({ choices: [{ message: { content: 'OK' }, finish_reason: 'stop' }] }));
  });
  const p = await startProxy(t, {
    UPSTREAM_BASE: mock.url, STATUS_ENABLED: '1', PROXY_API_KEY: 'client',
    PROBE_SECRET_SHA256: createHash('sha256').update(token).digest('hex'),
    UPSTASH_REDIS_REST_URL: 'http://127.0.0.1:' + port, UPSTASH_REDIS_REST_TOKEN: 'local', VERCEL: '',
  });
  const url = p.base + '/v1/probes';
  const client = { headers: { Authorization: 'Bearer client' } };
  assert.equal((await fetchLocal(url, { headers })).status, 401);
  assert.equal((await fetchLocal(url, { ...client, method: 'POST' })).status, 403);
  assert.equal((await fetchLocal(url, { method: 'POST' })).status, 403);
  const wrong = { Authorization: 'Bearer ' + 'b'.repeat(64) };
  assert.equal((await fetchLocal(url, { method: 'POST', headers: wrong })).status, 403);
  assert.equal(records.size, 0);
  const run = async () => (await fetchLocal(url, { method: 'POST', headers })).json();
  const runs = await Promise.all([run(), run()]);
  assert.equal(runs.filter(r => r.skipped).length, 1);
  assert.deepEqual(calls, names);
  const history = await fetchLocal(url, client);
  assert.equal(history.headers.get('cache-control'), 'no-store');
  const { samples } = await history.json();
  assert.equal(samples.length, 48);
  assert.equal(samples[1].slot - samples[0].slot, 1800000);
  const { results } = samples.find(s => s.results);
  assert.equal(results['35B'], 'HTTP 503');
  assert.equal(results['9B'], 'invalid');
  assert.ok(Number.isFinite(results['2B']));
  assert.deepEqual(await (await fetchLocal(proxy.base + '/v1/probes')).json(), { enabled: false });

  const [key, stored] = records.entries().next().value;
  const original = JSON.parse(stored);
  records.set(key, JSON.stringify({ ...original, extra: 'private', results: { ...results, secret: 'private' } }));
  const body = await (await fetchLocal(url, client)).text();
  assert.doesNotMatch(body, /private/);
  assert.deepEqual(JSON.parse(body).samples.find(s => s.results).results, results);
  records.set(key, JSON.stringify({ ...original, results: { ...results, '9B': 'private' } }));
  const corrupt = await fetchLocal(url, client);
  assert.equal(corrupt.status, 503);
  assert.doesNotMatch(await corrupt.text(), /private/);
  records.clear();
  const contents = ['<think>分析</think> ', '<think>未完成', '<think>分析</think>\nNice weather.'];
  names.forEach((name, index) => mock.respond(name, (_, res) => {
    res.end(JSON.stringify({ choices: [{ message: { content: contents[index] }, finish_reason: 'stop' }] }));
  }));
  await run();
  const checked = (await (await fetchLocal(url, client)).json()).samples.find(s => s.results).results;
  assert.equal(checked['35B'], 'invalid');
  assert.equal(checked['9B'], 'invalid');
  assert.ok(Number.isFinite(checked['2B']));
  records.clear();
  rejectSave = true;
  const failed = await fetchLocal(url, { method: 'POST', headers });
  assert.equal(failed.status, 503);
  assert.equal(failed.headers.get('cache-control'), 'no-store');
  assert.equal((await (await fetchLocal(url, client)).json()).samples.some(s => s.results), false);
});
