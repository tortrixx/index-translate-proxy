// 仅保存固定维度的日计数。客户端传入的自定义模型名不会进入存储。
const models = new Map([
  ['Index-Translate-35B-A3B', '35B'],
  ['Index-Translate-9B', '9B'],
  ['Index-Translate-2B', '2B'],
]);
const services = ['api', ...models.values()];
const MAX_CHARS = 1_048_576;
export const enabled = process.env.STATUS_ENABLED === '1';
const useUpstash = Boolean(process.env.UPSTASH_REDIS_REST_URL);
const endpoint = (process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL || '').replace(/\/+$/, '');
const token = useUpstash ? process.env.UPSTASH_REDIS_REST_TOKEN : process.env.KV_REST_API_TOKEN;
const prefix = 'index-translate:v1:' + (process.env.VERCEL_ENV || 'local') + ':';

export function beijingDay(now = Date.now()) {
  return new Date(now + 8 * 3600_000).toISOString().slice(0, 10);
}

// 只有翻译计数的多条写入需要事务。其他操作用 pipeline，省去 MULTI / EXEC。
async function redis(commands, atomic = false) {
  const local = !process.env.VERCEL && /^http:\/\/127\.0\.0\.1:\d+$/.test(endpoint);
  if (!token || (!local && !endpoint.startsWith('https://'))) throw new Error('Missing status configuration');
  const response = await fetch(endpoint + (atomic ? '/multi-exec' : '/pipeline'), {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify(commands),
    signal: AbortSignal.timeout(1800),
    redirect: 'error',
  });
  if (!response.ok) throw new Error('Status store unavailable');
  const data = await response.json();
  if (!Array.isArray(data) || data.length !== commands.length || data.some(entry => entry.error || !('result' in entry))) {
    throw new Error('Invalid Redis response');
  }
  return data.map(entry => entry.result);
}

// 按月份分桶。对同一请求的整体结果和各次尝试一次提交，避免并发读改写丢失计数。
export async function recordTranslation(requested, attempts, elapsed, day = beijingDay()) {
  const key = prefix + day.slice(0, 7);
  const commands = [];
  function increment(service, field, value = 1) {
    commands.push(['HINCRBY', key, [day.slice(-2), service, field].join(':'), value]);
  }
  function count(service, outcome, duration) {
    increment(service, outcome);
    if (outcome !== 'cancel') increment(service, 'ms', Math.round(duration));
  }
  const last = attempts.at(-1);
  count('api', last.outcome, elapsed);
  if (last.outcome === 'ok' && last.model !== requested) increment('api', 'fallback');
  for (const attempt of attempts) {
    const service = models.get(attempt.model);
    if (service) count(service, attempt.outcome, attempt.ms);
  }
  commands.push(['EXPIRE', key, 366 * 86400]);
  try {
    await redis(commands, true);
  } catch {
    console.warn('status_write_failed');
  }
}

export async function readStatus(page, today = beijingDay()) {
  const [year, month] = today.split('-').map(Number);
  const months = Array.from({ length: 3 }, (_, i) =>
    new Date(Date.UTC(year, month - 3 - page * 3 + i, 1)).toISOString().slice(0, 7));
  const data = await redis(months.map(m => ['HGETALL', prefix + m]));
  const series = services.map(id => ({ id, days: {} }));
  for (let i = 0; i < months.length; i++) {
    const fields = data[i];
    if (!Array.isArray(fields) || fields.length % 2) throw new Error('Invalid status fields');
    for (let j = 0; j < fields.length; j += 2) {
      const [day, id, field] = fields[j].split(':');
      const row = series.find(item => item.id === id);
      const value = Number(fields[j + 1]);
      if (!row || !/^\d\d$/.test(day) || !['ok', 'fail', 'cancel', 'ms', 'fallback'].includes(field) ||
          !Number.isSafeInteger(value) || value < 0) continue;
      const date = months[i] + '-' + day;
      row.days[date] ??= {};
      row.days[date][field] = value;
    }
  }
  return { enabled, today, months, series };
}

// 固定探测短句不含标签。只接受成对的前置思考块，正文必须有可见内容。
function hasProbeText(content) {
  content = content.replace(/\p{Default_Ignorable_Code_Point}/gu, '').toLowerCase();
  let thinking = false;
  let start = 0;
  for (const tag of content.matchAll(/<\/?think>/g)) {
    if (thinking) {
      if (tag[0] !== '</think>') return false;
    } else if (tag[0] !== '<think>' || content.slice(start, tag.index).trim()) {
      return false;
    }
    thinking = !thinking;
    start = tag.index + tag[0].length;
  }
  return !thinking && content.slice(start).trim().length > 0;
}

// 旁路观察，不改写转发字节。SSE 只保留未完成的事件，JSON 和单事件均有上限。
export function observeTranslation(stream, { probe = false } = {}) {
  const decoder = new TextDecoder();
  let buffer = '';
  let invalid = false;
  let text = false;
  let stopped = false;
  let done = false;
  function inspect(payload) {
    if (done) throw new Error('Unexpected data after DONE');
    if (stream && payload === '[DONE]') {
      done = true;
      return;
    }
    const event = JSON.parse(payload);
    if (event.error) invalid = true;
    // 多候选 SSE 可能交错到达，不能把其他候选的 stop 算给首个候选。
    const first = event.choices?.[0];
    const choice = stream && first?.index != null
      ? event.choices.find(item => item.index === 0)
      : first;
    const content = (stream ? choice?.delta : choice?.message)?.content;
    if (typeof content === 'string' && (probe ? hasProbeText(content) : content.trim())) text = true;
    if (choice?.finish_reason != null) {
      if (choice.finish_reason === 'stop') stopped = true;
      else invalid = true;
    }
  }
  return {
    push(chunk) {
      if (invalid) return;
      try {
        buffer += decoder.decode(chunk, { stream: true });
        if (stream) {
          const events = buffer.split(/\r?\n\r?\n/);
          buffer = events.pop();
          for (const event of events) {
            if (event.length > MAX_CHARS) {
              invalid = true;
              return;
            }
            const data = event.split(/\r?\n/).filter(line => line.startsWith('data:'));
            if (data.length) inspect(data.map(line => line.slice(5).trimStart()).join('\n'));
          }
        }
        // 分隔符可能跨块，最多保留尚未收齐的 \r\n\r。
        if (buffer.length > MAX_CHARS + (stream ? 3 : 0)) invalid = true;
      } catch {
        invalid = true;
      }
    },
    complete() {
      if (invalid) return false;
      try {
        buffer += decoder.decode();
        if (!stream) inspect(buffer);
        return !invalid && text && stopped && (!stream || (done && !buffer.trim()));
      } catch {
        return false;
      }
    },
  };
}

// 每半小时一个键。预占同一个键，避免延迟的定时任务和手动重跑重复请求上游。
const interval = 30 * 60_000;
const probeKey = slot => prefix + 'probe:' + slot;
const probeSlot = now => Math.floor(now / interval) * interval;

export async function recordProbes(probe) {
  const at = Date.now();
  const key = probeKey(probeSlot(at));
  const [claimed] = await redis([['SET', key, 'pending', 'NX', 'EX', 90]]);
  if (claimed === null) return { skipped: true };
  if (claimed !== 'OK') throw new Error('Unexpected probe claim result');
  const results = {};
  for (const [model, id] of models) results[id] = await probe(model);
  const sample = { at, results };
  const [saved] = await redis([['SET', key, JSON.stringify(sample), 'EX', 7 * 86400]]);
  if (saved !== 'OK') throw new Error('Probe was not saved');
  return sample;
}

export async function readProbes(now = Date.now()) {
  const end = probeSlot(now);
  // 多读一格，在新一轮尚未到期时仍显示最近 48 个时段。
  const slots = Array.from({ length: 49 }, (_, i) => end - (48 - i) * interval);
  const [values] = await redis([['MGET', ...slots.map(probeKey)]]);
  if (!Array.isArray(values) || values.length !== slots.length) throw new Error('Invalid probe history');
  const samples = values.map((value, i) => {
    const slot = slots[i];
    if (value === null || value === 'pending') return { slot };
    const { at, results } = JSON.parse(value);
    if (!Number.isSafeInteger(at) || probeSlot(at) !== slot) throw new Error('Invalid probe timestamp');
    const sample = { slot, at, results: {} };
    for (const id of models.values()) {
      const v = results[id];
      const failure = typeof v === 'string' && /^(timeout|network|invalid|HTTP [1-5]\d\d)$/.test(v);
      if (!failure && !(Number.isSafeInteger(v) && v >= 0)) throw new Error('Invalid probe result');
      sample.results[id] = v;
    }
    return sample;
  });
  // Actions 计划在 :07 和 :37 触发，为调度和执行留出时间。
  if (!samples.at(-1).results && now - end < 15 * 60_000) samples.pop();
  return { enabled: true, samples: samples.slice(-48) };
}
