import assert from 'node:assert/strict';
import { EventEmitter, getEventListeners, once } from 'node:events';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
// 本文件独立运行，模拟请求不应读取部署凭据或触发真实统计。
for (const key of ['PROXY_API_KEY', 'STATUS_ENABLED', 'DEFAULT_MODEL', 'FALLBACK_MODELS',
  'CONNECT_TIMEOUT_MS', 'IDLE_TIMEOUT_MS']) delete process.env[key];
process.env.FALLBACK_COOLDOWN_MS = '0';
const { default: handler } = await import('../lib/proxy.js');

const firstEvent = Buffer.from('data: first\n\n');
const doneEvent = Buffer.from('data: [DONE]\n\n');

class SlowResponse extends EventEmitter {
  pauseFirstWrite = true;
  chunks = [];
  headers = new Map();
  headersSent = false;
  writableEnded = false;
  writableFinished = false;
  destroyed = false;

  setHeader(name, value) {
    this.headers.set(name.toLowerCase(), value);
  }

  write(chunk) {
    assert.equal(this.destroyed || this.writableEnded, false);
    this.headersSent = true;
    this.chunks.push(chunk);
    this.emit('chunk');
    // 保持首块背压，直到测试显式触发 drain。
    return !this.pauseFirstWrite || this.chunks.length > 1;
  }

  end() {
    this.writableEnded = true;
    this.writableFinished = true;
  }

  destroy() {
    this.destroyed = true;
    this.emit('close');
  }
}

test('仅显式 stream: true 请求未压缩的上游响应', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 204 }));
  for (const stream of [true, false, undefined, 'true']) {
    const req = Object.assign(new PassThrough(), {
      method: 'POST', url: '/v1/chat/completions',
      headers: { 'content-type': 'application/json' },
      body: { messages: [{ role: 'user', content: 'hello' }], stream },
    });
    const res = new SlowResponse();
    await handler(req, res);

    const { headers, body } = fetch.mock.calls.at(-1).arguments[1];
    assert.equal(headers['Accept-Encoding'], stream === true ? 'identity' : undefined);
    assert.equal(JSON.parse(body).stream, stream);
    assert.equal(res.statusCode, 204);
    assert.match(res.headers.get('server-timing'), /^proxy_request;dur=\d+\.\d, upstream_headers;dur=\d+\.\d$/);
  }
});

for (const scenario of ['finish', 'deadline']) {
  test(`连续 SSE 在跨过模拟暂停后处理 55 秒边界 (${scenario})`, { timeout: 3_000 }, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    t.mock.method(console, 'warn', () => {});
    const req = Object.assign(new PassThrough(), {
      method: 'POST', url: '/v1/chat/completions',
      headers: { 'content-type': 'application/json' },
      body: { messages: [{ role: 'user', content: 'hello' }] },
    });
    const res = new SlowResponse();
    res.pauseFirstWrite = false;
    const fetching = once(req, 'fetching', { signal: AbortSignal.timeout(2_000) });
    let sendHeaders;
    let source;
    let upstreamSignal;
    t.mock.method(globalThis, 'fetch', (_, { signal }) => new Promise((resolve) => {
      upstreamSignal = signal;
      const body = new ReadableStream({
        start(controller) {
          source = controller;
          signal.addEventListener('abort', () => controller.error(signal.reason), { once: true });
        },
      });
      sendHeaders = () => resolve(new Response(body, { headers: { 'Content-Type': 'text/event-stream' } }));
      req.emit('fetching');
    }));
    const pending = handler(req, res);
    await fetching;
    // 在首轮连接预算内收到响应头，单独验证整条流的 55 秒时限。
    t.mock.timers.tick(15_000);
    sendHeaders();
    await new Promise(setImmediate);
    assert.equal(res.headersSent, false);
    assert.equal(res.headers.has('server-timing'), false);

    async function deliver(bytes) {
      const written = once(res, 'chunk', { signal: AbortSignal.timeout(2_000) });
      source.enqueue(bytes);
      await written;
    }
    await deliver(firstEvent);
    assert.match(res.headers.get('server-timing'), /^proxy_request;dur=\d+\.\d, upstream_headers;dur=\d+\.\d, upstream_first_chunk;dur=\d+\.\d$/);
    t.mock.timers.tick(20_000);
    await deliver(firstEvent);
    t.mock.timers.tick(19_999);
    await deliver(firstEvent);
    assert.equal(upstreamSignal.aborted, false);

    if (scenario === 'finish') {
      await deliver(doneEvent);
      source.close();
      await pending;
      assert.equal(res.writableEnded, true);
      assert.equal(res.destroyed, false);
      assert.deepEqual(res.chunks, [firstEvent, firstEvent, firstEvent, doneEvent]);
    } else {
      t.mock.timers.tick(1);
      await pending;
      assert.equal(upstreamSignal.reason.code, 'proxy_deadline');
      assert.equal(res.writableEnded, false);
      assert.equal(res.destroyed, true);
      assert.deepEqual(res.chunks, [firstEvent, firstEvent, firstEvent]);
    }
  });
}

async function startBackpressure(t) {
  const req = Object.assign(new PassThrough(), {
    method: 'POST', url: '/v1/chat/completions',
    headers: { 'content-type': 'application/json' },
    body: { messages: [{ role: 'user', content: 'hello' }] },
  });
  const res = new SlowResponse();
  const timers = new Map();
  t.mock.method(globalThis, 'setTimeout', (fn, ms) => {
    const id = Symbol();
    timers.set(id, { fn, ms });
    return id;
  });
  t.mock.method(globalThis, 'clearTimeout', (id) => timers.delete(id));

  let pulls = 0;
  let cancelled = false;
  let signal;
  const stream = new ReadableStream({
    pull(controller) {
      pulls++;
      if (pulls === 1) controller.enqueue(firstEvent);
      else {
        controller.enqueue(doneEvent);
        controller.close();
      }
    },
    cancel() { cancelled = true; },
  }, { highWaterMark: 0 });
  t.mock.method(globalThis, 'fetch', async (_, opts) => {
    signal = opts.signal;
    return new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } });
  });
  const firstWrite = once(res, 'chunk', { signal: AbortSignal.timeout(2_000) });
  const pending = handler(req, res);
  await firstWrite;
  assert.equal(pulls, 1);
  assert.equal(res.listenerCount('drain'), 1);
  assert.equal(timers.size, 1, '背压期间只有总时限计时器');
  return { req, res, stream, pending, timers, signal, cancelled: () => cancelled };
}

function assertReleased({ req, res, stream, timers, signal }) {
  assert.equal(stream.locked, false);
  assert.equal(timers.size, 0);
  assert.equal(getEventListeners(signal, 'abort').length, 0);
  assert.equal(req.listenerCount('error'), 0);
  for (const event of ['close', 'drain', 'error']) assert.equal(res.listenerCount(event), 0);
}

test('慢速下游触发背压，停止读取直到 drain，再按原字节完成', { timeout: 3_000 }, async (t) => {
  const state = await startBackpressure(t);
  state.res.emit('drain');
  await state.pending;
  assert.deepEqual(state.res.chunks, [firstEvent, doneEvent]);
  assert.equal(state.res.writableEnded, true);
  assert.equal(state.cancelled(), false);
  assertReleased(state);
});

for (const cancellation of ['close', 'request-error', 'deadline']) {
  test(`背压期间 ${cancellation} 会解除 drain 等待并清理资源`, { timeout: 3_000 }, async (t) => {
    const state = await startBackpressure(t);
    if (cancellation === 'deadline') {
      t.mock.method(console, 'warn', () => {});
      const [{ fn, ms }] = state.timers.values();
      assert.equal(ms, 55_000);
      fn();
    } else if (cancellation === 'request-error') {
      state.req.emit('error', new Error('aborted'));
    } else {
      state.res.destroy();
      state.res.emit('close');
    }
    await state.pending;
    assert.deepEqual(state.res.chunks, [firstEvent]);
    assert.equal(state.signal.aborted, true);
    assert.equal(state.cancelled(), true);
    assert.equal(state.res.writableEnded, false);
    assert.equal(state.res.destroyed, true);
    assertReleased(state);
  });
}

test('504 错误正文取消未完成时也能降级，最后一次限流响应原样返回', async t => {
  t.mock.method(console, 'warn', () => {});
  const models = [];
  const cleanup = Promise.withResolvers();
  let cancelled = false;
  t.mock.method(globalThis, 'fetch', async (_, { body }) => {
    models.push(JSON.parse(body).model);
    if (models.length === 1) return new Response(new ReadableStream({
      cancel() {
        cancelled = true;
        return cleanup.promise;
      },
    }), { status: 504 });
    const last = models.length === 3;
    return new Response('limited', {
      status: last ? 429 : 503, headers: { 'Retry-After': last ? '7' : '30' },
    });
  });
  const req = Object.assign(new PassThrough(), {
    method: 'POST', url: '/v1/chat/completions', headers: { 'content-type': 'application/json' },
    body: { messages: [{ role: 'user', content: 'hello' }] },
  });
  const res = new SlowResponse();
  res.pauseFirstWrite = false;
  const pending = handler(req, res);
  try {
    await new Promise(setImmediate);
    assert.equal(cancelled, true);
    assert.equal(res.writableEnded, true);
    assert.deepEqual(models, ['Index-Translate-35B-A3B', 'Index-Translate-9B', 'Index-Translate-2B']);
    assert.equal(res.statusCode, 429);
    assert.equal(res.headers.get('retry-after'), '7');
    assert.equal(res.headers.get('x-proxy-model'), models[2]);
    assert.equal(Buffer.concat(res.chunks).toString(), 'limited');
  } finally {
    cleanup.reject(new Error('late cancellation failure'));
    await pending;
  }
});

for (const status of [400, 200]) {
  test(`收到 ${status} 响应头后无正文，只有成功响应可因首块超时降级`, { timeout: 3000 }, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    t.mock.method(console, 'warn', () => {});
    const models = [];
    t.mock.method(globalThis, 'fetch', async (_, { signal, body }) => {
      models.push(JSON.parse(body).model);
      if (models.length > 1) return new Response('ok');
      return new Response(new ReadableStream({
        start(source) {
          signal.addEventListener('abort', () => source.error(signal.reason), { once: true });
        },
      }), { status });
    });
    const req = Object.assign(new PassThrough(), {
      method: 'POST', url: '/v1/chat/completions', headers: { 'content-type': 'application/json' },
      body: { messages: [{ role: 'user', content: 'hello' }] },
    });
    const res = new SlowResponse();
    res.pauseFirstWrite = false;
    const pending = handler(req, res);
    await new Promise(setImmediate);
    t.mock.timers.tick(19_000);
    await pending;
    const expected = ['Index-Translate-35B-A3B'];
    if (status === 200) expected.push('Index-Translate-9B');
    assert.deepEqual(models, expected);
    assert.equal(res.statusCode, status === 200 ? 200 : 504);
  });
}
