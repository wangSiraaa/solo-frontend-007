/**
 * 数据模型与样例生成器。
 * 20 条河段；观察按全局自增序号 seq 产生，每条观察带幂等键 obsId。
 * 复核带幂等键 reviewId，服务端只入账一次。
 */
import { randomUUID } from 'node:crypto';

export const REACH_COUNT = 20;

const REACH_NAMES = [
  '清溪河口', '北湾桥', '老码头', '鹿鸣堰', '青石滩',
  '白沙渡', '回龙闸', '竹溪村', '双塔下', '柳叶洲',
  '横江坝', '赤岩脚', '渔灯巷', '桐梓坳', '白鹭汀',
  '铁索关', '黄泥塘', '云台山脚', '断桥湾', '归海口',
];

export function buildReaches() {
  return REACH_NAMES.map((name, i) => {
    const id = `R${String(i + 1).padStart(2, '0')}`;
    return {
      id,
      name,
      // 保证水位（米）
      baseLevel: 2 + ((i * 7) % 5) + Number((i % 3) * 0.35),
      warnLevel: 6 + (i % 4),
      // 河道剖面采样点：距岸距离与河底高程
      section: buildSection(i),
    };
  });
}

function buildSection(seed) {
  const points = [];
  const width = 60 + (seed % 5) * 10;
  for (let d = 0; d <= width; d += 5) {
    const half = width / 2;
    const depth = 4 + (seed % 3) * 1.2;
    // 梯形河槽
    const bed = -depth * Math.max(0, 1 - Math.abs(d - half) / half) ** 1.4;
    points.push({ d, z: Number(bed.toFixed(2)) });
  }
  return { width, points };
}

/**
 * 内存存储：观察按 seq 保存，复核按 reviewId 去重。
 */
export class Store {
  constructor(reaches) {
    this.reaches = reaches;
    this.observations = new Map(); // obsId -> observation
    this.reviews = new Map(); // reviewId -> review
    this.seq = 0;
    this.epoch = 0; // 每次 reset 递增，保证跨样例批次 obsId 不重复
    this.maxPerReach = 600;
    this.byReach = new Map(reaches.map((r) => [r.id, []]));
  }

  reset() {
    this.observations.clear();
    this.reviews.clear();
    this.seq = 0;
    this.epoch += 1;
    for (const list of this.byReach.values()) list.length = 0;
  }

  /** 为指定河段生成一条观察；obsId 含批次号，重放/重复推送测试可稳定复现。 */
  generate(reachId, now = Date.now()) {
    const reach = this.reaches.find((r) => r.id === reachId);
    if (!reach) throw new Error(`unknown reach ${reachId}`);
    this.seq += 1;
    const seq = this.seq;
    const obsId = `obs-e${this.epoch}-${reachId}-${seq}`;
    const wave = Math.sin(seq / 9 + reach.baseLevel) * 0.6;
    const level = Number((reach.baseLevel + wave + (seq % 7) * 0.08).toFixed(3));
    const obs = {
      obsId,
      seq,
      reachId,
      ts: now,
      level,
      flow: Number((120 + (seq % 13) * 7 + wave * 10).toFixed(1)),
      warn: level >= reach.warnLevel,
    };
    this.observations.set(obsId, obs);
    const list = this.byReach.get(reachId);
    list.push(obs);
    if (list.length > this.maxPerReach) list.splice(0, list.length - this.maxPerReach);
    return obs;
  }

  /** 重复推送一笔已经入账的观察（用于模拟服务端重复推送）。 */
  duplicate(obsId) {
    return this.observations.get(obsId) ?? null;
  }

  addReview(input) {
    const reviewId = input.reviewId || `rv-${randomUUID()}`;
    const existed = this.reviews.get(reviewId);
    if (existed) return { review: existed, duplicated: true };
    const review = {
      reviewId,
      reachId: input.reachId,
      obsId: input.obsId ?? null,
      result: input.result, // 'accepted' 已受理 | 'unconfirmed' 未确认
      note: input.note ?? '',
      reviewer: input.reviewer ?? '值班员',
      ts: input.ts ?? Date.now(),
    };
    this.reviews.set(reviewId, review);
    return { review, duplicated: false };
  }

  history(reachId, afterSeq = 0, limit = 500) {
    return this.byReach
      .get(reachId)
      .filter((o) => o.seq > afterSeq)
      .slice(-limit);
  }

  reviewsForReach(reachId) {
    return [...this.reviews.values()]
      .filter((r) => r.reachId === reachId)
      .sort((a, b) => b.ts - a.ts);
  }
}
