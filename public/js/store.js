/**
 * 客户端数据层：
 *  - 观察按 obsId、复核按 reviewId 幂等入账，重复推送只入账一次；
 *  - SSE 断线由浏览器自动重连（Last-Event-ID），服务端补发缺失观察；
 *  - 断线期间复核进入待确认队列（localStorage 持久化），恢复后按同一 reviewId 重试；
 *  - 所选河段与复核结果刷新后仍可查到。
 */
const STORAGE_KEY = 'inspect-console:v1';

function uuid() {
  if (globalThis.crypto?.randomUUID) return crypto.randomUUID();
  return `id-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function loadPersisted() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return { reviews: [], pending: [], selectedReachId: null };
    const parsed = JSON.parse(raw);
    return {
      reviews: Array.isArray(parsed.reviews) ? parsed.reviews : [],
      pending: Array.isArray(parsed.pending) ? parsed.pending : [],
      selectedReachId: parsed.selectedReachId ?? null,
    };
  } catch {
    return { reviews: [], pending: [], selectedReachId: null };
  }
}

export class InspectStore extends EventTarget {
  constructor() {
    super();
    const persisted = loadPersisted();
    this.reaches = [];
    this.observations = new Map(); // obsId -> observation
    this.reviews = new Map(); // reviewId -> review
    this.pending = new Map(); // reviewId -> review request（待确认）
    this.latestByReach = new Map(); // reachId -> observation
    this.lastSeq = 0;
    this.selectedReachId = persisted.selectedReachId;
    this.filterReachId = '';
    this.online = navigator.onLine;
    this.sseConnected = false;
    this.historyLoaded = new Set(); // 已拉取过全量历史的河段
    this.metrics = {
      observationsDeduped: 0,
      reviewsDeduped: 0,
      reviewsSubmitted: 0,
      reviewsConfirmed: 0,
      staleResponsesDiscarded: 0,
      reconnects: 0,
      lastCatchUpMs: null,
    };
    for (const r of persisted.reviews) this.reviews.set(r.reviewId, r);
    for (const p of persisted.pending) this.pending.set(p.reviewId, p);
  }

  persist() {
    const data = {
      reviews: [...this.reviews.values()].slice(-200),
      pending: [...this.pending.values()],
      selectedReachId: this.selectedReachId,
    };
    localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
  }

  on(evt, handler) {
    this.addEventListener(evt, handler);
    return () => this.removeEventListener(evt, handler);
  }

  emit(evt, detail) {
    this.dispatchEvent(new CustomEvent(evt, { detail }));
  }

  setReaches(reaches) {
    this.reaches = reaches;
    if (!this.selectedReachId || !reaches.some((r) => r.id === this.selectedReachId)) {
      this.selectedReachId = reaches[0]?.id ?? null;
    }
    this.emit('reaches');
    this.emit('change');
  }

  selectReach(reachId) {
    if (reachId === this.selectedReachId) return;
    this.selectedReachId = reachId;
    this.persist();
    this.emit('select');
    this.emit('change');
  }

  setFilter(reachId) {
    this.filterReachId = reachId;
    this.emit('change');
  }

  /** 观察入账：幂等。返回 true 表示新记录，false 表示重复被丢弃。 */
  ingestObservation(obs) {
    if (!obs || !obs.obsId) return false;
    if (this.observations.has(obs.obsId)) {
      this.metrics.observationsDeduped += 1;
      return false;
    }
    this.observations.set(obs.obsId, obs);
    if (obs.seq > this.lastSeq) this.lastSeq = obs.seq;
    const prev = this.latestByReach.get(obs.reachId);
    if (!prev || obs.seq > prev.seq) this.latestByReach.set(obs.reachId, obs);
    this.emit('observation', obs);
    this.emit('change');
    return true;
  }

  /** 复核入账：幂等。 */
  ingestReview(review) {
    if (!review || !review.reviewId) return false;
    if (this.reviews.has(review.reviewId)) {
      this.metrics.reviewsDeduped += 1;
      return false;
    }
    this.reviews.set(review.reviewId, review);
    this.pending.delete(review.reviewId);
    this.persist();
    this.emit('review', review);
    this.emit('change');
    return true;
  }

  /** 服务端历史批量入账，逐条走幂等。 */
  ingestHistory(list) {
    let added = 0;
    for (const obs of list) if (this.ingestObservation(obs)) added += 1;
    return added;
  }

  latestReviewForReach(reachId) {
    let latest = null;
    for (const r of this.reviews.values()) {
      if (r.reachId === reachId && (!latest || r.ts > latest.ts)) latest = r;
    }
    return latest;
  }

  pendingForReach(reachId) {
    return [...this.pending.values()].filter((p) => p.reachId === reachId);
  }

  observationsForReach(reachId) {
    return [...this.observations.values()]
      .filter((o) => o.reachId === reachId)
      .sort((a, b) => a.seq - b.seq);
  }

  /**
   * 标记复核。离线或请求失败时进入待确认队列；
   * reviewId 在首次生成后保持不变，重试与服务端去重都靠它。
   */
  async submitReview(reachId, result, note = '') {
    const latest = this.latestByReach.get(reachId) ?? null;
    const reviewId = `rv-${uuid()}`;
    const review = {
      reviewId,
      reachId,
      obsId: latest?.obsId ?? null,
      result,
      note,
      ts: Date.now(),
    };
    this.metrics.reviewsSubmitted += 1;
    this.pending.set(reviewId, review);
    this.persist();
    this.emit('change');
    await this._postReview(review);
    return reviewId;
  }

  async _postReview(review) {
    try {
      const resp = await fetch('/api/reviews', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(review),
      });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const data = await resp.json();
      this.ingestReview(data.review);
      this.metrics.reviewsConfirmed += 1;
      this.emit('confirmed', { review: data.review, duplicated: data.duplicated });
      return true;
    } catch (err) {
      // 留在待确认队列，等 SSE 重连/浏览器 online 后重试
      this.persist();
      this.emit('change');
      return false;
    }
  }

  async flushPending() {
    if (!this.pending.size) return;
    const startedAt = performance.now();
    const queued = [...this.pending.values()];
    for (const review of queued) {
      // 顺序提交；服务端按 reviewId 幂等，重复重试不会产生第二条
      await this._postReview(review);
    }
    if (this.metrics.lastCatchUpMs == null && !this.pending.size) {
      this.metrics.lastCatchUpMs = Math.round(performance.now() - startedAt);
    }
    this.emit('flush');
    this.emit('catchup-done', {
      elapsedMs: Math.round(performance.now() - startedAt),
      remaining: this.pending.size,
    });
    this.emit('change');
  }

  setSseConnected(connected) {
    const wasConnected = this.sseConnected;
    this.sseConnected = connected;
    this.online = navigator.onLine && connected;
    if (connected && !wasConnected) {
      this.metrics.reconnects += 1;
      this.emit('reconnect');
      this.flushPending();
    }
    this.emit('connection');
    this.emit('change');
  }

  /** 浏览器网络状态变化即时反映到界面，不等 EventSource 的延迟报错 */
  bindNetworkEvents() {
    window.addEventListener('offline', () => {
      this.online = false;
      this.emit('connection');
      this.emit('change');
    });
    window.addEventListener('online', () => {
      this.online = this.sseConnected;
      this.emit('connection');
      this.flushPending();
      this.emit('change');
    });
  }

  connectSse() {
    const es = new EventSource('/api/stream');
    es.addEventListener('observation', (e) => {
      try {
        this.ingestObservation(JSON.parse(e.data));
      } catch {
        /* 忽略坏帧 */
      }
    });
    es.addEventListener('review', (e) => {
      try {
        this.ingestReview(JSON.parse(e.data));
      } catch {
        /* 忽略坏帧 */
      }
    });
    es.addEventListener('control', (e) => {
      try {
        const msg = JSON.parse(e.data);
        this.emit('control', msg);
      } catch {
        /* 忽略坏帧 */
      }
    });
    es.onopen = () => this.setSseConnected(true);
    es.onerror = () => this.setSseConnected(false);
    this.bindNetworkEvents();
    return es;
  }
}
