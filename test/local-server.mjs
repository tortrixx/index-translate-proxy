// 复刻本项目的 Vercel rewrites、显式路由和 application/json body getter。
import { readFile } from 'node:fs/promises';
import http from 'node:http';
import { PassThrough } from 'node:stream';
import { pathToFileURL } from 'node:url';
import health from '../api/v1/index.js';
import status from '../api/v1/status.js';
import probes from '../api/v1/probes.js';
import models from '../api/v1/models.js';
import chat from '../api/v1/chat/completions.js';
import completions from '../api/v1/completions.js';
import responses from '../api/v1/responses.js';

const { rewrites } = JSON.parse(await readFile(new URL('../vercel.json', import.meta.url), 'utf8'));
const routes = new Map([
  ['/api/v1', health],
  ['/api/v1/models', models],
  ['/api/v1/probes', probes],
  ['/api/v1/status', status],
  ['/api/v1/chat/completions', chat],
  ['/api/v1/completions', completions],
  ['/api/v1/responses', responses],
]);

function rewrite(pathname) {
  for (const { source, destination } of rewrites) {
    if (source === pathname) return destination;
    const prefix = source.slice(0, -':path*'.length);
    if (source.endsWith(':path*') && pathname.startsWith(prefix)) {
      return destination.replace(':path*', pathname.slice(prefix.length));
    }
  }
  return pathname;
}

export function createLocalServer({
  prepareBody = process.env.PREPARE_BODY !== '0',
  page = process.env.PAGE_OVERRIDE || new URL('../public/index.html', import.meta.url),
} = {}) {
  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      if ((url.pathname === '/' || url.pathname === '/index.html') && req.method === 'GET') {
        const html = await readFile(page);
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.end(html);
        return;
      }

      const path = rewrite(url.pathname).replace(/\/$/, '');
      req.url = path + url.search;
      const handler = routes.get(path);
      if (!handler) {
        res.writeHead(404).end();
        return;
      }
      const contentType = req.headers['content-type']?.split(';')[0].trim().toLowerCase();
      if (prepareBody && req.method === 'POST' && /^application\/(?:[\w.+-]+\+)?json$/.test(contentType)) {
        const chunks = [];
        // Vercel 在暴露 body getter 前先执行平台请求体限制。
        let bytes = 0;
        for await (const chunk of req.iterator({ destroyOnReturn: false })) {
          bytes += chunk.length;
          if (bytes > 4_500_000) {
            res.writeHead(413).end();
            return;
          }
          chunks.push(chunk);
        }
        const raw = Buffer.concat(chunks, bytes);
        // Vercel 恢复已消费的 body。自定义 JSON 媒体类型的 getter 返回 undefined。
        const replay = new PassThrough().end(raw);
        req.read = replay.read.bind(replay);
        Object.defineProperty(req, 'body', {
          get() {
            if (contentType !== 'application/json') return undefined;
            try {
              return bytes ? JSON.parse(raw) : {};
            } catch {
              throw Object.assign(new Error('Invalid JSON'), { statusCode: 400 });
            }
          },
        });
      }
      await handler(req, res);
    } catch (err) {
      if (res.destroyed || req.aborted) return;
      if (res.headersSent) res.destroy();
      else {
        console.error(err);
        res.writeHead(500).end();
      }
    }
  });
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const port = Number(process.env.PORT || 8080);
  const server = createLocalServer();
  server.listen(port, '127.0.0.1', () => {
    console.log(`[local-server] http://127.0.0.1:${server.address().port}`);
  });
}
