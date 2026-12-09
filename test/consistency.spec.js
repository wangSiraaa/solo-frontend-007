import { test, expect } from '@playwright/test';
import { startSample, stopSample, serverState, waitFor, waitForApp, storeCounts, metrics } from './helpers.js';

test.describe('业务一致性：接收、筛选、复核与幂等', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/');
    await waitForApp(page);
  });

  test.afterEach(async () => {
    // 留待全局，不做强制停止；每个用例 start 都会重置存储
  });

  test('90 秒 × 10 条/秒 × 20 河段样例：客户端观察不重不漏，列表可筛选', async ({ page }) => {
    test.setTimeout(120_000); // 样例本身持续 90 秒，加上投递与断言余量
    await startSample(page, { durationSec: 90, ratePerSec: 10 });

    // 等服务端生成完毕
    await waitFor(
      async () => (await serverState(page)).generating === false,
      { timeout: 110_000, interval: 500, label: '90 秒样例生成完毕' },
    );
    const server = await serverState(page);
    expect(server.observations).toBe(900);
    expect(server.seq).toBe(900);

    // 给 SSE 一点时间投递最后几条
    await waitFor(async () => (await storeCounts(page)).observations === 900, {
      timeout: 10_000,
      label: '客户端收齐 900 条',
    });

    const counts = await storeCounts(page);
    expect(counts.observations).toBe(900);
    expect(counts.lastSeq).toBe(900);

    // 20 条河段都在列表里
    await expect(page.locator('[data-testid="reach-row"]')).toHaveCount(20);

    // 每河段轮询收到 45 条
    const perReach = await page.evaluate(() => {
      const s = window.__console.store;
      return Object.fromEntries(
        s.reaches.map((r) => [r.id, s.observationsForReach(r.id).length]),
      );
    });
    for (const n of Object.values(perReach)) expect(n).toBe(45);

    // 筛选只显示目标河段（列表绘制有 250ms 节流，用自动重试的 toHaveCount）
    await page.locator('[data-testid="reach-filter"]').selectOption('R07');
    await expect(page.locator('[data-testid="reach-row"]')).toHaveCount(1);
    await expect(page.locator('[data-testid="reach-row"]').first()).toContainText('R07');
    await page.locator('[data-testid="reach-filter"]').selectOption('');
    await expect(page.locator('[data-testid="reach-row"]')).toHaveCount(20);
  });

  test('复核可标记受理/未确认，刷新后所选河段与结果仍可查', async ({ page }) => {
    await startSample(page, { durationSec: 4, ratePerSec: 10 });
    await waitFor(async () => (await storeCounts(page)).observations >= 20, { label: '收到样例' });

    // 选中 R03 并标记受理
    await page.locator('button[data-action="select"][data-reach="R03"]').click();
    await page.locator('button[data-action="accept"][data-reach="R03"]').click();
    await expect(page.locator('tr[data-reach="R03"] [data-testid="review-status"]'))
      .toHaveText('已受理');

    // R05 标记未确认
    await page.locator('button[data-action="unconfirm"][data-reach="R05"]').click();
    await expect(page.locator('tr[data-reach="R05"] [data-testid="review-status"]'))
      .toHaveText('未确认');

    const before = await storeCounts(page);
    expect(before.reviews).toBe(2);

    // 刷新：所选河段与复核结果仍在
    await page.reload();
    await waitForApp(page);

    const persisted = await page.evaluate(() => {
      const s = window.__console.store;
      return {
        selected: s.selectedReachId,
        r03: s.latestReviewForReach('R03')?.result,
        r05: s.latestReviewForReach('R05')?.result,
        total: s.reviews.size,
      };
    });
    expect(persisted.selected).toBe('R03');
    expect(persisted.r03).toBe('accepted');
    expect(persisted.r05).toBe('unconfirmed');
    expect(persisted.total).toBe(2);

    // 服务端同样只有 2 条复核
    const state = await serverState(page);
    expect(state.reviews).toBe(2);
    await stopSample(page);
  });

  test('重复推送的观察与重复提交的复核只入账一次', async ({ page }) => {
    await startSample(page, { durationSec: 3, ratePerSec: 10 });
    await waitFor(async () => (await storeCounts(page)).observations >= 20, { label: '收到样例' });
    await stopSample(page); // 停掉实时流，确保数量变化只来自重复推送
    await page.waitForTimeout(300);

    const before = await storeCounts(page);
    // 取一条已入账观察，让服务端原样再推一次
    const target = await page.evaluate(() => {
      const s = window.__console.store;
      return s.observationsForReach('R01').at(-1).obsId;
    });
    const dupResp = await page.request.post('/api/test/duplicate', { data: { obsId: target } });
    expect(dupResp.ok()).toBeTruthy();
    await page.waitForTimeout(600);

    const after = await storeCounts(page);
    expect(after.observations).toBe(before.observations); // 数量不变
    const m = await metrics(page);
    expect(m.observationsDeduped).toBeGreaterThanOrEqual(1);

    // 复核幂等：直接用同一 reviewId 打两次服务端
    const review = { reviewId: 'rv-dup-test-1', reachId: 'R02', result: 'accepted', ts: Date.now() };
    const r1 = await page.request.post('/api/reviews', { data: review });
    const r2 = await page.request.post('/api/reviews', { data: review });
    const j1 = await r1.json();
    const j2 = await r2.json();
    expect(j1.duplicated).toBe(false);
    expect(j2.duplicated).toBe(true);

    await waitFor(async () => (await storeCounts(page)).reviews >= 1, { label: '复核经 SSE 入账' });
    const state = await serverState(page);
    expect(state.reviews).toBe(1); // 服务端也只有一条
    await stopSample(page);
  });

  test('断线期间可继续标记并显示待确认，重连补发后自动追平且只入账一次', async ({ page }) => {
    await startSample(page, { durationSec: 20, ratePerSec: 10 });
    await waitFor(async () => (await storeCounts(page)).observations >= 30, { label: '初始样例' });

    const seqAtOffline = (await storeCounts(page)).lastSeq;

    // 记录追平事件，然后断网
    const catchUp = page.evaluate(
      () =>
        new Promise((resolve) => {
          window.__console.store.on('catchup-done', (e) => resolve(e.detail));
        }),
    );

    await page.context().setOffline(true);
    await expect(page.locator('[data-testid="conn-status"]')).toContainText('网络中断');

    // 离线标记两条复核
    await page.locator('button[data-action="accept"][data-reach="R01"]').click();
    await page.locator('button[data-action="unconfirm"][data-reach="R02"]').click();

    await expect(page.locator('[data-testid="pending-pill"]')).toContainText('待确认 2 条');
    await expect(page.locator('tr[data-reach="R01"] [data-testid="review-status"]'))
      .toContainText('待确认');

    // 离线期间服务端仍在生成观察
    await page.waitForTimeout(2500);
    await page.context().setOffline(false);

    // 浏览器 EventSource 自动重连，服务端按 Last-Event-ID 补发
    const detail = await catchUp;
    expect(detail.remaining).toBe(0);
    expect(detail.elapsedMs).toBeGreaterThan(0);
    console.log(`[验收] 断线后首次复核追平耗时: ${detail.elapsedMs} ms`);

    await expect(page.locator('[data-testid="pending-pill"]')).toBeHidden();
    await expect(page.locator('tr[data-reach="R01"] [data-testid="review-status"]'))
      .toHaveText('已受理');
    await expect(page.locator('tr[data-reach="R02"] [data-testid="review-status"]'))
      .toHaveText('未确认');

    // 补发的观察全部到齐且无重复
    await waitFor(
      async () => {
        const c = await storeCounts(page);
        const server = await serverState(page);
        return c.observations === server.observations;
      },
      { timeout: 15_000, label: '补发观察与服务端对齐' },
    );
    const counts = await storeCounts(page);
    const server = await serverState(page);
    expect(counts.observations).toBe(server.observations);
    expect(counts.lastSeq).toBe(server.seq);
    expect(counts.lastSeq).toBeGreaterThan(seqAtOffline);
    expect(counts.reviews).toBe(2);
    expect(counts.pending).toBe(0);

    const m = await metrics(page);
    expect(m.reconnects).toBeGreaterThanOrEqual(1);
    await stopSample(page);
  });
});
