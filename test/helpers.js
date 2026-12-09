/**
 * 测试公共工具：样例生成控制、轮询等待、指标读取。
 */
import { expect } from '@playwright/test';

export async function waitForApp(page) {
  await page.waitForFunction(() => window.__console?.store != null, null, { timeout: 15_000 });
  await waitFor(() => page.locator('[data-testid="reach-row"]').count(), {
    label: '河段列表渲染',
  });
}

export async function startSample(page, opts = {}) {
  const body = { durationSec: opts.durationSec ?? 90, ratePerSec: opts.ratePerSec ?? 10 };
  const resp = await page.request.post('/api/test/start', { data: body });
  expect(resp.ok()).toBeTruthy();
  return resp.json();
}

export async function stopSample(page) {
  await page.request.post('/api/test/stop');
}

export async function serverState(page) {
  const resp = await page.request.get('/api/test/state');
  return resp.json();
}

export async function waitFor(fn, { timeout = 15_000, interval = 200, label = 'condition' } = {}) {
  const deadline = Date.now() + timeout;
  let last;
  while (Date.now() < deadline) {
    try {
      last = await fn();
      if (last) return last;
    } catch (err) {
      last = err;
    }
    await new Promise((r) => setTimeout(r, interval));
  }
  throw new Error(`等待超时: ${label}; 最后结果: ${String(last)}`);
}

export async function metrics(page) {
  return page.evaluate(() => window.__console.store.metrics);
}

export async function storeCounts(page) {
  return page.evaluate(() => {
    const s = window.__console.store;
    return {
      observations: s.observations.size,
      reviews: s.reviews.size,
      pending: s.pending.size,
      lastSeq: s.lastSeq,
      historyLoaded: [...s.historyLoaded],
    };
  });
}
