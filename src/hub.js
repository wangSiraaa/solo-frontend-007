/**
 * SSE 连接管理与事件总线。
 * 观察事件带 id: <seq>，浏览器 EventSource 断线重连时自动回传 Last-Event-ID，
 * 服务端据此补发缺失观察；同一条观察可能被再次推送，客户端按 obsId 幂等去重。
 */
export class Hub {
  constructor(store) {
    this.store = store;
    this.clients = new Set();
  }

  add(res) {
    this.clients.add(res);
    res.on('close', () => this.clients.delete(res));
  }

  broadcastObservation(obs) {
    const payload =
      `id: ${obs.seq}\n` +
      `event: observation\ndata: ${JSON.stringify(obs)}\n\n`;
    this._writeAll(payload);
  }

  broadcastReview(review) {
    const payload = `event: review\ndata: ${JSON.stringify(review)}\n\n`;
    this._writeAll(payload);
  }

  _writeAll(payload) {
    for (const res of this.clients) {
      try {
        res.write(payload);
      } catch {
        this.clients.delete(res);
      }
    }
  }

  /**
   * 向单个连接补发 afterSeq 之后的观察（重连追平）。
   * 复核全量重放：客户端按 reviewId 幂等，规模在演示范围内可接受。
   */
  replay(res, afterSeq) {
    let count = 0;
    for (const reach of this.store.reaches) {
      for (const obs of this.store.history(reach.id, afterSeq)) {
        res.write(
          `id: ${obs.seq}\nevent: observation\ndata: ${JSON.stringify(obs)}\n\n`,
        );
        count += 1;
      }
    }
    const reviews = [...this.store.reviews.values()].sort((a, b) => a.ts - b.ts);
    for (const review of reviews) {
      res.write(`event: review\ndata: ${JSON.stringify(review)}\n\n`);
    }
    return { observations: count, reviews: reviews.length };
  }
}
