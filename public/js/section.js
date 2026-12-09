/**
 * 剖面分析视图（按需动态加载，首屏不请求本模块也不请求历史数据）。
 *
 * 竞态保护：每次打开从模块级单调计数器领取全局唯一 token，切换/关闭后
 * 旧请求即使迟到也无法通过新视图的校验，甲剖面不得覆盖乙。
 * 生命周期：关闭即移除 DOM 与全部监听，反复开合不保留额外对象（配合主程序
 * 只在首次打开拉取该河段历史），保证记录不重、不漏、无泄漏。
 */
let viewTokenSeq = 0;

export function createSectionView(root, store) {
  let token = ++viewTokenSeq; // 每个实例全局唯一，杜绝跨实例 token 碰撞
  let disposed = false;
  const unsubscribe = store.on('observation', onLive);
  const reachId = store.selectedReachId;
  let series = new Map(store.observationsForReach(reachId).map((o) => [o.obsId, o]));

  const el = document.createElement('div');
  el.className = 'section-overlay';
  el.dataset.testid = 'section-view';
  el.innerHTML = `
    <div class="section-panel" role="dialog" aria-label="河段剖面分析">
      <header class="section-head">
        <h2 id="section-title">剖面分析</h2>
        <button type="button" class="btn-close" data-testid="section-close" aria-label="关闭剖面">×</button>
      </header>
      <p class="section-sub" data-role="sub"></p>
      <div class="chart-wrap">
        <svg data-role="chart" viewBox="0 0 640 260" preserveAspectRatio="none" aria-label="水位过程线"></svg>
        <div class="chart-state" data-role="state"></div>
      </div>
      <div class="profile-wrap">
        <svg data-role="profile" viewBox="0 0 640 200" aria-label="河道剖面图"></svg>
      </div>
    </div>`;
  root.appendChild(el);

  const chartSvg = el.querySelector('[data-role="chart"]');
  const profileSvg = el.querySelector('[data-role="profile"]');
  const stateEl = el.querySelector('[data-role="state"]');
  const subEl = el.querySelector('[data-role="sub"]');
  const reach = store.reaches.find((r) => r.id === reachId);
  el.querySelector('#section-title').textContent =
    `${reachId} · ${reach?.name ?? ''} · 剖面分析`;
  subEl.textContent = `河段 ${reachId}｜历史连续序列 + 实时新观察`;
  el.querySelector('.btn-close').addEventListener('click', dispose);

  function syncState(text) {
    stateEl.textContent = text;
    stateEl.dataset.count = String(series.size);
  }

  function onLive(event) {
    const obs = event.detail;
    if (disposed || obs.reachId !== reachId) return;
    if (series.has(obs.obsId)) return; // 双保险：实时通道同样幂等
    series.set(obs.obsId, obs);
    renderChart();
    syncState(`实时序列 ${series.size} 条（含新到达观察）`);
  }

  async function loadHistory() {
    const myToken = token;
    stateEl.textContent = '正在加载历史观察…';
    const t0 = performance.now();
    let resp;
    try {
      resp = await fetch(`/api/history?reachId=${encodeURIComponent(reachId)}`);
    } catch (err) {
      if (myToken !== token) return; // 已被切换/关闭作废
      stateEl.textContent = `历史加载失败：${err.message}`;
      return;
    }
    if (myToken !== token) {
      store.metrics.staleResponsesDiscarded += 1;
      store.emit('stale', { reachId });
      return; // 慢请求迟到：当前视图已属于别的河段，甲的剖面不得覆盖乙
    }
    const data = await resp.json();
    let added = 0;
    for (const obs of data.observations) {
      if (store.ingestObservation(obs)) added += 1;
      series.set(obs.obsId, store.observations.get(obs.obsId));
    }
    store.historyLoaded.add(reachId);
    syncState(
      `历史 ${data.observations.length} 条（新增入账 ${added} 条，请求 ${Math.round(performance.now() - t0)} ms）`,
    );
    renderChart();
    renderProfile();
  }

  function renderChart() {
    const rows = [...series.values()].sort((a, b) => a.seq - b.seq);
    if (!rows.length) {
      chartSvg.innerHTML = '';
      return;
    }
    const W = 640;
    const H = 260;
    const pad = 34;
    const levels = rows.map((r) => r.level);
    const min = Math.min(...levels) - 0.2;
    const max = Math.max(...levels) + 0.2;
    const x = (i) => pad + (i / Math.max(1, rows.length - 1)) * (W - pad * 2);
    const y = (v) => H - pad - ((v - min) / (max - min || 1)) * (H - pad * 2);
    const path = rows.map((r, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(r.level).toFixed(1)}`).join(' ');
    const last = rows[rows.length - 1];
    chartSvg.innerHTML = `
      <line x1="${pad}" y1="${y(reach?.warnLevel ?? max)}" x2="${W - pad}" y2="${y(reach?.warnLevel ?? max)}"
            stroke="#e08a3c" stroke-dasharray="6 5" stroke-width="1.5"></line>
      <text x="${pad + 4}" y="${y(reach?.warnLevel ?? max) - 4}" class="svg-note">警戒水位 ${reach?.warnLevel ?? ''}m</text>
      <path d="${path}" fill="none" stroke="#2f7fc1" stroke-width="2"></path>
      <circle cx="${x(rows.length - 1)}" cy="${y(last.level)}" r="4" fill="#c0392b"></circle>
      <text x="${pad}" y="18" class="svg-note">最新 ${last.level} m · 共 ${rows.length} 条连续观察</text>`;
  }

  function renderProfile() {
    if (!reach?.section) return;
    const { width, points } = reach.section;
    const W = 640;
    const H = 200;
    const pad = 30;
    const xs = (d) => pad + (d / width) * (W - pad * 2);
    const zs = points.map((p) => p.z);
    const zMin = Math.min(...zs, -1);
    const zMax = Math.max(...zs, latestLevel() + 0.5);
    const ys = (z) => H - pad - ((z - zMin) / (zMax - zMin || 1)) * (H - pad * 2);
    const bed = points.map((p, i) => `${i ? 'L' : 'M'}${xs(p.d).toFixed(1)},${ys(p.z).toFixed(1)}`).join(' ');
    const waterY = ys(latestLevel());
    const area = `${bed} L${xs(width).toFixed(1)},${waterY} L${xs(0).toFixed(1)},${waterY} Z`;
    profileSvg.innerHTML = `
      <path d="${area}" fill="rgba(47,127,193,.28)"></path>
      <path d="${bed}" fill="none" stroke="#4a4a4a" stroke-width="2"></path>
      <line x1="${pad}" y1="${waterY}" x2="${W - pad}" y2="${waterY}" stroke="#2f7fc1" stroke-width="2"></line>
      <text x="${W - pad - 150}" y="${waterY - 6}" class="svg-note">当前水位 ${latestLevel()} m</text>`;
  }

  function latestLevel() {
    const rows = [...series.values()].sort((a, b) => b.seq - a.seq);
    return rows[0]?.level ?? reach?.baseLevel ?? 0;
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    token += 1; // 作废任何在途请求
    unsubscribe();
    el.remove();
  }

  // 仅首次打开拉取历史；再次打开复用已入账序列，不产生新的历史请求
  if (!store.historyLoaded.has(reachId)) {
    token += 1;
    loadHistory();
  } else {
    syncState(`已载入历史序列 ${series.size} 条（复用本地数据，无新增请求）`);
    renderChart();
    renderProfile();
  }

  return { dispose, reachId };
}
