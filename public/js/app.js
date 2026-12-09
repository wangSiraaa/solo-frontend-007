/**
 * 巡检台主界面：河段列表、筛选、复核标记、连接/待确认状态、剖面入口。
 * 剖面以覆盖层打开，不改变列表控件的布局位置（位移 0 px）。
 * 剖面模块通过动态 import() 按需加载，首屏不请求剖面专属脚本与历史数据。
 */

export function mountApp(root, store) {
  root.innerHTML = `
    <header class="topbar">
      <div class="brand">
        <span class="brand-dot"></span>
        <h1>河道巡检台</h1>
      </div>
      <div class="conn" data-testid="conn-status">
        <span class="conn-dot" data-role="dot"></span>
        <span data-role="conn-text">连接中…</span>
        <span class="pending-pill" data-role="pending" hidden data-testid="pending-pill"></span>
      </div>
    </header>
    <main class="layout">
      <aside class="sidebar">
        <label class="filter-label" for="reach-filter">按河段筛选</label>
        <select id="reach-filter" data-testid="reach-filter"></select>
        <div class="legend">
          <span><i class="tag tag-accepted"></i>已受理</span>
          <span><i class="tag tag-unconfirmed"></i>未确认</span>
          <span><i class="tag tag-pending"></i>待确认（离线）</span>
        </div>
      </aside>
      <section class="list-panel">
        <table class="reach-table">
          <thead>
            <tr>
              <th>河段</th><th>最新水位 (m)</th><th>流量 (m³/s)</th>
              <th>观察序号</th><th>复核状态</th><th class="col-actions">操作</th>
            </tr>
          </thead>
          <tbody data-testid="reach-rows"></tbody>
        </table>
      </section>
    </main>
    <div data-role="layer"></div>`;

  const filter = root.querySelector('#reach-filter');
  const rowsEl = root.querySelector('[data-testid="reach-rows"]');
  const layerEl = root.querySelector('[data-role="layer"]');
  const connText = root.querySelector('[data-role="conn-text"]');
  const connDot = root.querySelector('[data-role="dot"]');
  const pendingEl = root.querySelector('[data-role="pending"]');
  let sectionHandle = null;

  // reaches 异步到达后填充筛选；setReaches 会触发 reaches 事件
  const renderFilter = () => {
    filter.innerHTML =
      '<option value="">全部河段</option>' +
      store.reaches.map((r) => `<option value="${r.id}">${r.id} · ${r.name}</option>`).join('');
    filter.value = store.filterReachId;
  };
  store.on('reaches', renderFilter);
  renderFilter();
  filter.addEventListener('change', () => store.setFilter(filter.value));

  function visibleReaches() {
    return store.filterReachId
      ? store.reaches.filter((r) => r.id === store.filterReachId)
      : store.reaches;
  }

  function statusFor(reachId) {
    const pending = store.pendingForReach(reachId);
    if (pending.length) {
      return { cls: 'tag-pending', text: `待确认 ${pending.length}` };
    }
    const review = store.latestReviewForReach(reachId);
    if (!review) return { cls: 'tag-none', text: '未复核' };
    return review.result === 'accepted'
      ? { cls: 'tag-accepted', text: '已受理' }
      : { cls: 'tag-unconfirmed', text: '未确认' };
  }

  function renderRows() {
    const rows = visibleReaches().map((r) => {
      const latest = store.latestByReach.get(r.id);
      const st = statusFor(r.id);
      const selected = r.id === store.selectedReachId;
      return `
        <tr data-reach="${r.id}" class="${selected ? 'row-selected' : ''}" data-testid="reach-row">
          <td><button type="button" class="link-btn" data-action="select" data-reach="${r.id}">
              ${r.id} · ${r.name}${r.id === store.selectedReachId ? ' ✓' : ''}</button></td>
          <td>${latest ? `${latest.level}${latest.warn ? ' ⚠' : ''}` : '—'}</td>
          <td>${latest ? latest.flow : '—'}</td>
          <td>${latest ? latest.seq : '—'}</td>
          <td><span class="tag ${st.cls}" data-testid="review-status">${st.text}</span></td>
          <td class="col-actions">
            <button type="button" class="btn btn-accept" data-action="accept" data-reach="${r.id}">标记受理</button>
            <button type="button" class="btn btn-unconfirm" data-action="unconfirm" data-reach="${r.id}">标记未确认</button>
            <button type="button" class="btn btn-section" data-action="section" data-reach="${r.id}" data-testid="open-section">剖面</button>
          </td>
        </tr>`;
    });
    rowsEl.innerHTML = rows.join('');
    renderConn();
  }

  function renderConn() {
    const pendingCount = store.pending.size;
    // 以 store.online 为准：浏览器 offline 事件即时生效，不必等 SSE 延迟报错
    if (store.online) {
      connText.textContent = '实时连接正常';
      connDot.className = 'conn-dot online';
    } else {
      connText.textContent = navigator.onLine
        ? '连接中断，正在重连…'
        : '网络中断，可继续标记复核';
      connDot.className = 'conn-dot offline';
    }
    if (pendingCount > 0) {
      pendingEl.hidden = false;
      pendingEl.textContent = `待确认 ${pendingCount} 条`;
    } else {
      pendingEl.hidden = true;
      pendingEl.textContent = '';
    }
  }

  rowsEl.addEventListener('click', async (event) => {
    const btn = event.target.closest('button[data-action]');
    if (!btn) return;
    const { action, reach } = btn.dataset;
    if (action === 'select') {
      store.selectReach(reach);
      renderRows();
    } else if (action === 'accept' || action === 'unconfirm') {
      btn.disabled = true; // 立即反馈，避免双击产生重复请求（服务端另有 reviewId 幂等兜底）
      const result = action === 'accept' ? 'accepted' : 'unconfirmed';
      await store.submitReview(reach, result);
      renderRows();
    } else if (action === 'section') {
      await openSection(reach);
    }
  });

  async function openSection(reachId) {
    store.selectReach(reachId);
    if (sectionHandle) {
      sectionHandle.dispose();
      sectionHandle = null;
    }
    // 第一次打开剖面才下载剖面专属脚本
    const { createSectionView } = await import('./section.js');
    sectionHandle = createSectionView(layerEl, store);
  }

  // 数据通道高频（10 次/秒）：表格绘制节流到 250ms 合并，数据本身仍逐条实时入账；
  // 用户操作（选择/复核）走立即渲染，剖面打开不影响表格布局
  let renderQueued = false;
  const scheduleRender = () => {
    if (renderQueued) return;
    renderQueued = true;
    setTimeout(() => {
      renderQueued = false;
      renderRows();
    }, 250);
  };
  store.on('change', scheduleRender);
  store.on('select', renderRows);
  store.on('connection', renderConn);
  store.on('reconnect', renderConn);

  return {
    render: renderRows,
    openSection,
    closeSection() {
      sectionHandle?.dispose();
      sectionHandle = null;
    },
  };
}
