/**
 * 河道巡检台 HTTP 服务（仅依赖 Node 内置模块）。
 *
 * 路由：
 *   GET  /api/reaches              河段清单（含剖面几何）
 *   GET  /api/history?reachId&afterSeq  某河段历史观察（支持延迟注入模拟慢请求）
 *   GET  /api/reviews?reachId      复核记录
 *   POST /api/reviews              提交复核（按 reviewId 幂等，重复提交只入账一次）
 *   GET  /api/stream               SSE：观察/复核推送，重连按 Last-Event-ID 补发
 *
 * 演示与验收控制接口：
 *   POST /api/test/start           启动 10 条/秒 的样例生成（默认 90 秒、20 河段轮询）
 *   POST /api/test/stop
 *   POST /api/test/duplicate       重复推送一笔已入账观察
 *   POST /api/test/slow-history    给历史接口注入人工延迟
 */
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { dirname, join, normalize, extname } from 'node:path';
import { existsSync, statSync, createReadStream } from 'node:fs';
import { buildReaches, Store } from './store.js';
import { Hub } from './hub.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = process.argv.includes('--prod') ? 'dist' : 'public';
const WEB_ROOT = join(__dirname, '..', ROOT);
const PORT = Number(process.env.PORT || 5179);

const reaches = buildReaches();
const store = new Store(reaches);
const hub = new Hub(store);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

let generator = null;
let historyDelayMs = 0;

function sendJson(res, status, body) {
  const buf = Buffer.from(JSON.stringify(body));
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': buf.length,
    'Cache-Control': 'no-store',
  });
  res.end(buf);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > 1e6) reject(new Error('body too large'));
      else chunks.push(c);
    });
    req.on('end', () => {
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function serveStatic(req, res) {
  const url = new URL(req.url, `http://${req.headers.host}`);
  let pathname = decodeURIComponent(url.pathname);
  if (pathname === '/') pathname = '/index.html';
  const filePath = normalize(join(WEB_ROOT, pathname));
  if (!filePath.startsWith(WEB_ROOT) || !existsSync(filePath) || !statSync(filePath).isFile()) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('404 Not Found');
    return;
  }
  const size = statSync(filePath).size;
  res.writeHead(200, {
    'Content-Type': MIME[extname(filePath)] || 'application/octet-stream',
    'Content-Length': size,
    // HTML 不缓存；静态资源短时缓存，验收用全新上下文加载
    'Cache-Control': extname(filePath) === '.html' ? 'no-store' : 'public, max-age=60',
  });
  createReadStream(filePath).pipe(res);
}

function startGenerator({ durationSec = 90, ratePerSec = 10 } = {}) {
  stopGenerator();
  store.reset();
  const total = durationSec * ratePerSec;
  const intervalMs = 1000 / ratePerSec;
  const startedAt = Date.now();
  let emitted = 0;

  // 漂移自校正调度：每个 tick 按墙钟时间轴计算应发序号，
  // 事件循环卡顿导致落后时在同一 tick 内补齐，避免 setInterval 累积漂移。
  const tick = () => {
    const expected = Math.min(total, Math.max(0, Math.floor((Date.now() - startedAt) / intervalMs)));
    while (emitted < expected) {
      const reach = reaches[emitted % reaches.length];
      const obs = store.generate(reach.id, Date.now());
      hub.broadcastObservation(obs);
      emitted += 1;
    }
    if (emitted >= total) {
      stopGenerator();
      broadcastControl({ type: 'generator-done', total });
      return;
    }
    const nextDelay = Math.max(0, intervalMs - ((Date.now() - startedAt) % intervalMs));
    generator = setTimeout(tick, nextDelay);
  };
  generator = setTimeout(tick, intervalMs);
  generator.unref?.();
  return { total, intervalMs, startedAt };
}

function stopGenerator() {
  if (generator) {
    clearTimeout(generator);
    generator = null;
  }
}

function broadcastControl(data) {
  for (const res of hub.clients) {
    try {
      res.write(`event: control\ndata: ${JSON.stringify(data)}\n\n`);
    } catch {
      /* 连接已断开 */
    }
  }
}

async function handleApi(req, res, url) {
  const route = url.pathname;

  if (req.method === 'GET' && route === '/api/reaches') {
    sendJson(res, 200, reaches.map(({ section, ...r }) => ({ ...r })));
    return;
  }

  if (req.method === 'GET' && route === '/api/history') {
    const reachId = url.searchParams.get('reachId') || '';
    const afterSeq = Number(url.searchParams.get('afterSeq') || 0);
    if (!store.byReach.has(reachId)) return sendJson(res, 404, { error: 'unknown reach' });
    const delay = Number(url.searchParams.get('delay') ?? historyDelayMs);
    if (delay > 0) await new Promise((r) => setTimeout(r, Math.min(delay, 10000)));
    sendJson(res, 200, { reachId, afterSeq, observations: store.history(reachId, afterSeq) });
    return;
  }

  if (req.method === 'GET' && route === '/api/reviews') {
    const reachId = url.searchParams.get('reachId');
    const all = reachId ? store.reviewsForReach(reachId) : [...store.reviews.values()];
    sendJson(res, 200, { reviews: all.sort((a, b) => b.ts - a.ts) });
    return;
  }

  if (req.method === 'POST' && route === '/api/reviews') {
    const body = await readBody(req);
    if (!body.reachId || !['accepted', 'unconfirmed'].includes(body.result)) {
      return sendJson(res, 400, { error: 'reachId and valid result are required' });
    }
    const { review, duplicated } = store.addReview(body);
    if (!duplicated) hub.broadcastReview(review);
    sendJson(res, duplicated ? 200 : 201, { review, duplicated });
    return;
  }

  if (req.method === 'GET' && route === '/api/stream') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store',
      Connection: 'keep-alive',
    });
    res.write(`event: control\ndata: ${JSON.stringify({ type: 'connected' })}\n\n`);
    const lastId = req.headers['last-event-id'] || url.searchParams.get('lastEventId') || '';
    const afterSeq = Number(lastId || 0);
    if (afterSeq > 0) {
      const replayed = hub.replay(res, afterSeq);
      res.write(`event: control\ndata: ${JSON.stringify({ type: 'replayed', ...replayed })}\n\n`);
    }
    const heartbeat = setInterval(() => {
      try {
        res.write(': heartbeat\n\n');
      } catch {
        clearInterval(heartbeat);
      }
    }, 15000);
    res.on('close', () => clearInterval(heartbeat));
    hub.add(res);
    return;
  }

  if (req.method === 'POST' && route === '/api/test/start') {
    const body = await readBody(req).catch(() => ({}));
    const info = startGenerator(body);
    sendJson(res, 200, { ok: true, ...info });
    return;
  }

  if (req.method === 'POST' && route === '/api/test/stop') {
    stopGenerator();
    sendJson(res, 200, { ok: true });
    return;
  }

  if (req.method === 'POST' && route === '/api/test/duplicate') {
    const body = await readBody(req).catch(() => ({}));
    const obs = store.duplicate(body.obsId);
    if (!obs) return sendJson(res, 404, { error: 'obsId not found' });
    hub.broadcastObservation(obs); // 同 id 同 obsId 再推一次
    sendJson(res, 200, { ok: true, obs });
    return;
  }

  if (req.method === 'POST' && route === '/api/test/slow-history') {
    const body = await readBody(req).catch(() => ({}));
    historyDelayMs = Math.max(0, Number(body.ms || 0));
    sendJson(res, 200, { ok: true, historyDelayMs });
    return;
  }

  if (req.method === 'GET' && route === '/api/test/state') {
    sendJson(res, 200, {
      seq: store.seq,
      observations: store.observations.size,
      reviews: store.reviews.size,
      generating: generator !== null,
      historyDelayMs,
    });
    return;
  }

  sendJson(res, 404, { error: 'not found' });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  try {
    if (url.pathname.startsWith('/api/')) {
      await handleApi(req, res, url);
    } else {
      serveStatic(req, res);
    }
  } catch (err) {
    if (!res.headersSent) sendJson(res, 500, { error: String(err.message || err) });
  }
});

server.listen(PORT, () => {
  console.log(`[inspection-console] root=${ROOT} listening on http://127.0.0.1:${PORT}`);
  // 本机演示：启动后自动跑一组 90 秒样例；测试可通过 /api/test/start 重置
  if (process.argv.includes('--auto')) {
    const info = startGenerator({ durationSec: 90, ratePerSec: 10 });
    console.log('[inspection-console] auto sample started', info);
  }
});

export { server, store, hub };
