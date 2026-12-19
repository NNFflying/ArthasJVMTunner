import type { DashboardSample, MemoryPool } from './parse';
import { classifyCollector, classifyPool } from './metrics';
import { formatPercent } from './format';

const MIB = 1024 * 1024;
const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;

/** Fixed-size rolling archive limits: 24 hours of minutes, 7 days of hours. */
export const MAX_TREND_MINUTES = 1440;
export const MAX_TREND_HOURS = 168;

export interface TrendBucket {
  key: number;
  firstAt: number;
  lastAt: number;
  sampleCount: number;
  heapSum: number;
  heapMin: number;
  heapMax: number;
  oldSum: number;
  oldCount: number;
  oldMax: number;
  metaSum: number;
  metaCount: number;
  metaMax: number;
  /** GC counts classified as young/old; gcTimeMs includes all collector deltas. */
  youngGc: number;
  oldGc: number;
  gcTimeMs: number;
  allocBytes: number;
  threadSum: number;
  threadMax: number;
}

export interface TrendSnapshot {
  minutes: TrendBucket[];
  hours: TrendBucket[];
}

function emptyBucket(key: number): TrendBucket {
  return {
    key,
    firstAt: key,
    lastAt: key,
    sampleCount: 0,
    heapSum: 0,
    heapMin: Infinity,
    heapMax: 0,
    oldSum: 0,
    oldCount: 0,
    oldMax: 0,
    metaSum: 0,
    metaCount: 0,
    metaMax: 0,
    youngGc: 0,
    oldGc: 0,
    gcTimeMs: 0,
    allocBytes: 0,
    threadSum: 0,
    threadMax: 0
  };
}

function findPoolByRole(pools: MemoryPool[], role: 'old' | 'metaspace'): MemoryPool | null {
  for (const pool of pools) {
    if (classifyPool(pool.name) === role) return pool;
  }
  return null;
}

function mergeBucketInto(target: TrendBucket, source: TrendBucket): void {
  if (source.sampleCount <= 0) return;
  if (target.sampleCount <= 0) {
    target.key = target.key ?? source.key;
    target.firstAt = source.firstAt;
    target.lastAt = source.lastAt;
    target.sampleCount = source.sampleCount;
    target.heapSum = source.heapSum;
    target.heapMin = source.heapMin;
    target.heapMax = source.heapMax;
    target.oldSum = source.oldSum;
    target.oldCount = source.oldCount;
    target.oldMax = source.oldMax;
    target.metaSum = source.metaSum;
    target.metaCount = source.metaCount;
    target.metaMax = source.metaMax;
    target.youngGc = source.youngGc;
    target.oldGc = source.oldGc;
    target.gcTimeMs = source.gcTimeMs;
    target.allocBytes = source.allocBytes;
    target.threadSum = source.threadSum;
    target.threadMax = source.threadMax;
    return;
  }
  target.firstAt = Math.min(target.firstAt, source.firstAt);
  target.lastAt = Math.max(target.lastAt, source.lastAt);
  target.sampleCount += source.sampleCount;
  target.heapSum += source.heapSum;
  target.heapMin = Math.min(target.heapMin, source.heapMin);
  target.heapMax = Math.max(target.heapMax, source.heapMax);
  target.oldSum += source.oldSum;
  target.oldCount += source.oldCount;
  target.oldMax = Math.max(target.oldMax, source.oldMax);
  target.metaSum += source.metaSum;
  target.metaCount += source.metaCount;
  target.metaMax = Math.max(target.metaMax, source.metaMax);
  target.youngGc += source.youngGc;
  target.oldGc += source.oldGc;
  target.gcTimeMs += source.gcTimeMs;
  target.allocBytes += source.allocBytes;
  target.threadSum += source.threadSum;
  target.threadMax = Math.max(target.threadMax, source.threadMax);
}

function cloneBucket(bucket: TrendBucket): TrendBucket {
  return { ...bucket };
}

/**
 * Streaming multi-resolution trend archive. Each sample is folded in O(1); memory is
 * bounded by fixed ring buffers (24h minutes + 7d hours), so leaving the app running
 * for days does not grow cache or AI prompt size without bound.
 */
export class TrendArchive {
  private minutes: TrendBucket[] = [];
  private hours: TrendBucket[] = [];
  private current: TrendBucket | null = null;
  private prevHeapUsed: number | null = null;
  private prevAt: number | null = null;
  private prevGc: Map<string, { count: number; time: number }> | null = null;

  reset(): void {
    this.minutes = [];
    this.hours = [];
    this.current = null;
    this.prevHeapUsed = null;
    this.prevAt = null;
    this.prevGc = null;
  }

  addSample(sample: DashboardSample): void {
    const minuteKey = Math.floor(sample.receivedAt / MINUTE_MS) * MINUTE_MS;
    if (!this.current || this.current.key !== minuteKey) {
      this.finalizeCurrent();
      this.current = emptyBucket(minuteKey);
    }
    const bucket = this.current;

    bucket.firstAt = Math.min(bucket.firstAt, sample.receivedAt);
    bucket.lastAt = Math.max(bucket.lastAt, sample.receivedAt);
    bucket.sampleCount += 1;
    bucket.heapSum += sample.heapUsed;
    bucket.heapMin = Math.min(bucket.heapMin, sample.heapUsed);
    bucket.heapMax = Math.max(bucket.heapMax, sample.heapUsed);

    const oldPool = findPoolByRole(sample.heapPools, 'old');
    if (oldPool) {
      bucket.oldSum += oldPool.used;
      bucket.oldCount += 1;
      bucket.oldMax = Math.max(bucket.oldMax, oldPool.used);
    }
    const metaPool = findPoolByRole(sample.nonheapPools, 'metaspace');
    if (metaPool) {
      bucket.metaSum += metaPool.used;
      bucket.metaCount += 1;
      bucket.metaMax = Math.max(bucket.metaMax, metaPool.used);
    }
    bucket.threadSum += sample.threadCount;
    bucket.threadMax = Math.max(bucket.threadMax, sample.threadCount);

    // Allocation estimate: positive heap delta between adjacent samples close in time.
    if (
      this.prevHeapUsed != null &&
      this.prevAt != null &&
      sample.receivedAt - this.prevAt <= 5000 &&
      sample.heapUsed > this.prevHeapUsed
    ) {
      bucket.allocBytes += sample.heapUsed - this.prevHeapUsed;
    }

    if (this.prevGc) {
      for (const g of sample.gc) {
        const prev = this.prevGc.get(g.name);
        if (!prev) continue;
        const dCount = Math.max(0, g.count - prev.count);
        const dTime = Math.max(0, g.time - prev.time);
        if (dCount <= 0 && dTime <= 0) continue;
        const kind = classifyCollector(g.name);
        if (kind === 'young') bucket.youngGc += dCount;
        else if (kind === 'old') bucket.oldGc += dCount;
        bucket.gcTimeMs += dTime;
      }
    }
    this.prevGc = new Map(sample.gc.map((g) => [g.name, { count: g.count, time: g.time }] as const));
    this.prevHeapUsed = sample.heapUsed;
    this.prevAt = sample.receivedAt;
  }

  private finalizeCurrent(): void {
    const current = this.current;
    if (!current || current.sampleCount <= 0) {
      this.current = null;
      return;
    }
    this.minutes.push(current);
    if (this.minutes.length > MAX_TREND_MINUTES) {
      this.minutes.splice(0, this.minutes.length - MAX_TREND_MINUTES);
    }
    const hourKey = Math.floor(current.key / HOUR_MS) * HOUR_MS;
    let hour = this.hours.length > 0 ? this.hours[this.hours.length - 1] : null;
    if (!hour || hour.key !== hourKey) {
      const existing = this.hours.find((h) => h.key === hourKey);
      if (existing) {
        hour = existing;
      } else {
        hour = emptyBucket(hourKey);
        this.hours.push(hour);
        if (this.hours.length > MAX_TREND_HOURS) {
          this.hours.splice(0, this.hours.length - MAX_TREND_HOURS);
        }
      }
    }
    mergeBucketInto(hour, current);
    this.current = null;
  }

  snapshot(): TrendSnapshot {
    const minutes = this.minutes.map(cloneBucket);
    const hours = this.hours.map(cloneBucket);
    if (this.current && this.current.sampleCount > 0) {
      const current = cloneBucket(this.current);
      if (minutes.length === 0 || minutes[minutes.length - 1].key !== current.key) {
        minutes.push(current);
        if (minutes.length > MAX_TREND_MINUTES) {
          minutes.splice(0, minutes.length - MAX_TREND_MINUTES);
        }
      }
      const hourKey = Math.floor(current.key / HOUR_MS) * HOUR_MS;
      const hour = hours.find((h) => h.key === hourKey);
      if (hour) {
        mergeBucketInto(hour, current);
      } else {
        const created = emptyBucket(hourKey);
        mergeBucketInto(created, current);
        hours.push(created);
        if (hours.length > MAX_TREND_HOURS) {
          hours.splice(0, hours.length - MAX_TREND_HOURS);
        }
      }
    }
    return { minutes, hours };
  }
}

export function trendSpanMs(snapshot: TrendSnapshot): number {
  if (snapshot.minutes.length === 0 && snapshot.hours.length === 0) return 0;
  let first = Infinity;
  let last = 0;
  for (const b of [...snapshot.minutes, ...snapshot.hours]) {
    if (b.sampleCount <= 0) continue;
    if (b.firstAt < first) first = b.firstAt;
    if (b.lastAt > last) last = b.lastAt;
  }
  return Number.isFinite(first) && last > first ? last - first : 0;
}

function trendAnchor(snapshot: TrendSnapshot): number | null {
  let last = 0;
  for (const b of snapshot.minutes) if (b.lastAt > last) last = b.lastAt;
  for (const b of snapshot.hours) if (b.lastAt > last) last = b.lastAt;
  return last > 0 ? last : null;
}

interface LinearFit {
  slopePerMin: number;
  r2: number;
}

function linearFit(points: Array<{ t: number; y: number }>): LinearFit | null {
  if (points.length < 2) return null;
  const t0 = points[0].t;
  let sumX = 0;
  let sumY = 0;
  let sumXY = 0;
  let sumXX = 0;
  let sumYY = 0;
  for (const p of points) {
    const x = (p.t - t0) / MINUTE_MS;
    sumX += x;
    sumY += p.y;
    sumXY += x * p.y;
    sumXX += x * x;
    sumYY += p.y * p.y;
  }
  const n = points.length;
  const denomX = n * sumXX - sumX * sumX;
  const denomY = n * sumYY - sumY * sumY;
  if (Math.abs(denomX) < 1e-9) return null;
  const slope = (n * sumXY - sumX * sumY) / denomX;
  const r = denomY > 1e-12 ? (n * sumXY - sumX * sumY) / Math.sqrt(denomX * denomY) : 0;
  return { slopePerMin: slope, r2: Math.max(0, Math.min(1, r * r)) };
}

interface TrendWindowStats {
  sampleCount: number;
  bucketCount: number;
  spanMs: number;
  heapAvgMiB: number;
  heapMaxMiB: number;
  heapSlope: LinearFit | null;
  oldAvgMiB: number | null;
  oldMaxMiB: number | null;
  oldSlope: LinearFit | null;
  metaAvgMiB: number | null;
  metaSlope: LinearFit | null;
  youngGcPerMin: number;
  oldGcPerMin: number;
  gcTimeShare: number;
  allocMiBPerSec: number;
  threadAvg: number;
}

function summarizeBuckets(buckets: TrendBucket[]): TrendWindowStats | null {
  if (buckets.length === 0) return null;
  let first = Infinity;
  let last = 0;
  let sampleCount = 0;
  let heapSum = 0;
  let heapMax = 0;
  let oldSum = 0;
  let oldCount = 0;
  let oldMax = 0;
  let metaSum = 0;
  let metaCount = 0;
  let youngGc = 0;
  let oldGc = 0;
  let gcTimeMs = 0;
  let allocBytes = 0;
  let threadSum = 0;
  const heapPoints: Array<{ t: number; y: number }> = [];
  const oldPoints: Array<{ t: number; y: number }> = [];
  const metaPoints: Array<{ t: number; y: number }> = [];
  for (const b of buckets) {
    if (b.sampleCount <= 0) continue;
    const mid = (b.firstAt + b.lastAt) / 2;
    if (b.firstAt < first) first = b.firstAt;
    if (b.lastAt > last) last = b.lastAt;
    sampleCount += b.sampleCount;
    heapSum += b.heapSum;
    heapMax = Math.max(heapMax, b.heapMax);
    oldSum += b.oldSum;
    oldCount += b.oldCount;
    oldMax = Math.max(oldMax, b.oldMax);
    metaSum += b.metaSum;
    metaCount += b.metaCount;
    youngGc += b.youngGc;
    oldGc += b.oldGc;
    gcTimeMs += b.gcTimeMs;
    allocBytes += b.allocBytes;
    threadSum += b.threadSum;
    heapPoints.push({ t: mid, y: b.heapSum / b.sampleCount / MIB });
    if (b.oldCount > 0) oldPoints.push({ t: mid, y: b.oldSum / b.oldCount / MIB });
    if (b.metaCount > 0) metaPoints.push({ t: mid, y: b.metaSum / b.metaCount / MIB });
  }
  if (sampleCount <= 0) return null;
  const spanMs = Math.max(1, last - first);
  const minutes = spanMs / MINUTE_MS;
  return {
    sampleCount,
    bucketCount: buckets.length,
    spanMs,
    heapAvgMiB: heapSum / sampleCount / MIB,
    heapMaxMiB: heapMax / MIB,
    heapSlope: linearFit(heapPoints),
    oldAvgMiB: oldCount > 0 ? oldSum / oldCount / MIB : null,
    oldMaxMiB: oldCount > 0 ? oldMax / MIB : null,
    oldSlope: linearFit(oldPoints),
    metaAvgMiB: metaCount > 0 ? metaSum / metaCount / MIB : null,
    metaSlope: linearFit(metaPoints),
    youngGcPerMin: youngGc / minutes,
    oldGcPerMin: oldGc / minutes,
    gcTimeShare: gcTimeMs / spanMs,
    allocMiBPerSec: allocBytes / (spanMs / 1000) / MIB,
    threadAvg: threadSum / sampleCount
  };
}

function formatSlope(fit: LinearFit | null): string {
  if (!fit) return '—';
  const sign = fit.slopePerMin > 0.005 ? '+' : '';
  return sign + fit.slopePerMin.toFixed(2) + ' MiB/min (R² ' + fit.r2.toFixed(2) + ')';
}

function compactMiB(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return '—';
  return value.toFixed(1);
}

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

function formatBucketTime(ms: number, withDate: boolean): string {
  const d = new Date(ms);
  const hm = pad2(d.getHours()) + ':' + pad2(d.getMinutes());
  return withDate ? d.getMonth() + 1 + '/' + d.getDate() + ' ' + hm : hm;
}

function bucketRangeLabel(bucket: TrendBucket): string {
  const multiDay = new Date(bucket.firstAt).toDateString() !== new Date(bucket.lastAt).toDateString();
  const span = bucket.lastAt - bucket.firstAt;
  const withDate = multiDay || span >= 24 * HOUR_MS;
  const start = formatBucketTime(bucket.firstAt, withDate);
  const end = formatBucketTime(bucket.lastAt, withDate);
  if (bucket.firstAt === bucket.lastAt || span < 1000) return start;
  return start + '–' + end;
}

function compressBuckets(buckets: TrendBucket[], maxRows: number): TrendBucket[] {
  if (buckets.length <= maxRows) return buckets.map(cloneBucket);
  const groupSize = Math.ceil(buckets.length / maxRows);
  const out: TrendBucket[] = [];
  for (let i = 0; i < buckets.length; i += groupSize) {
    const slice = buckets.slice(i, i + groupSize);
    if (slice.length === 0) continue;
    const merged = emptyBucket(slice[0].key);
    for (const b of slice) mergeBucketInto(merged, b);
    merged.key = slice[0].key;
    out.push(merged);
  }
  return out;
}

function trendTableLines(buckets: TrendBucket[], title: string): string[] {
  const lines: string[] = [];
  lines.push(title);
  lines.push('| 区间 | 样本 | 堆均/峰 MiB | 老年代均/峰 MiB | Meta均 MiB | 年轻GC | 老年代GC | GC耗时 ms | 分配 MiB/s | 线程均/峰 |');
  lines.push('| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |');
  for (const b of buckets) {
    const spanSec = Math.max(1, (b.lastAt - b.firstAt) / 1000);
    const heapAvg = b.heapSum / Math.max(1, b.sampleCount) / MIB;
    const oldAvg = b.oldCount > 0 ? b.oldSum / b.oldCount / MIB : null;
    const oldMax = b.oldCount > 0 ? b.oldMax / MIB : null;
    const metaAvg = b.metaCount > 0 ? b.metaSum / b.metaCount / MIB : null;
    const threadAvg = b.threadSum / Math.max(1, b.sampleCount);
    lines.push(
      '| ' + bucketRangeLabel(b) +
      ' | ' + b.sampleCount +
      ' | ' + compactMiB(heapAvg) + ' / ' + compactMiB(b.heapMax / MIB) +
      ' | ' + compactMiB(oldAvg) + ' / ' + compactMiB(oldMax) +
      ' | ' + compactMiB(metaAvg) +
      ' | ' + b.youngGc +
      ' | ' + b.oldGc +
      ' | ' + Math.round(b.gcTimeMs) +
      ' | ' + (b.allocBytes / spanSec / MIB).toFixed(1) +
      ' | ' + threadAvg.toFixed(0) + ' / ' + b.threadMax +
      ' |'
    );
  }
  return lines;
}

const TREND_HORIZONS: Array<{ label: string; ms: number; useHours: boolean }> = [
  { label: '15 分钟', ms: 15 * MINUTE_MS, useHours: false },
  { label: '1 小时', ms: 60 * MINUTE_MS, useHours: false },
  { label: '6 小时', ms: 6 * HOUR_MS, useHours: false },
  { label: '24 小时', ms: 24 * HOUR_MS, useHours: false },
  { label: '7 天', ms: 7 * 24 * HOUR_MS, useHours: true }
];

function selectWindow(snapshot: TrendSnapshot, anchor: number, horizonMs: number, useHours: boolean): TrendBucket[] {
  const source = useHours ? snapshot.hours : snapshot.minutes;
  const cutoff = anchor - horizonMs;
  return source.filter((b) => b.sampleCount > 0 && b.lastAt >= cutoff && b.key <= anchor);
}

function formatFeatureLine(label: string, stats: TrendWindowStats): string {
  const parts: string[] = [];
  parts.push('覆盖 ' + Math.max(1, Math.round(stats.spanMs / MINUTE_MS)) + ' 分钟');
  parts.push('堆均/峰 ' + compactMiB(stats.heapAvgMiB) + '/' + compactMiB(stats.heapMaxMiB) + ' MiB');
  parts.push('堆斜率 ' + formatSlope(stats.heapSlope));
  if (stats.oldAvgMiB != null) {
    parts.push('老年代均/峰 ' + compactMiB(stats.oldAvgMiB) + '/' + compactMiB(stats.oldMaxMiB) + ' MiB（斜率 ' + formatSlope(stats.oldSlope) + '）');
  }
  if (stats.metaAvgMiB != null) {
    parts.push('Meta 均 ' + compactMiB(stats.metaAvgMiB) + ' MiB（斜率 ' + formatSlope(stats.metaSlope) + '）');
  }
  parts.push('年轻GC ' + stats.youngGcPerMin.toFixed(1) + ' 次/分');
  parts.push('老年代GC ' + stats.oldGcPerMin.toFixed(2) + ' 次/分');
  parts.push('GC时间占比 ' + formatPercent(stats.gcTimeShare));
  parts.push('分配 ' + stats.allocMiBPerSec.toFixed(1) + ' MiB/s');
  parts.push('线程均 ' + stats.threadAvg.toFixed(0));
  return '- 近 ' + label + '：' + parts.join('；');
}

export interface TrendSectionOptions {
  /** Delta digests only include the compact feature lines, not the compressed table. */
  compact?: boolean;
}

/**
 * Build a bounded long-term trend summary for AI: fixed horizon feature lines plus
 * spike-preserving compressed sample rows (at most 16). Returns '' for short sessions
 * where the regular digest's 1/5/15-minute windows are already enough.
 */
export function buildTrendDigestSection(snapshot: TrendSnapshot | null | undefined, options: TrendSectionOptions = {}): string {
  if (!snapshot) return '';
  const spanMs = trendSpanMs(snapshot);
  if (spanMs < 35 * MINUTE_MS) return '';
  const anchor = trendAnchor(snapshot);
  if (anchor == null) return '';
  const lines: string[] = [];
  lines.push('## 长期趋势摘要（多分辨率压缩）');
  const start = Math.min(...snapshot.minutes.map((b) => b.firstAt).filter((v) => Number.isFinite(v)), ...snapshot.hours.map((b) => b.firstAt));
  const end = Math.max(...snapshot.minutes.map((b) => b.lastAt), ...snapshot.hours.map((b) => b.lastAt));
  lines.push(
    '- 归档覆盖：' + formatBucketTime(start, true) + ' ~ ' + formatBucketTime(end, true) +
    '（' + Math.max(1, Math.round(spanMs / MINUTE_MS)) + ' 分钟）；分钟桶 ' + snapshot.minutes.length + '/' + MAX_TREND_MINUTES +
    '，小时桶 ' + snapshot.hours.length + '/' + MAX_TREND_HOURS
  );
  lines.push('');
  lines.push('### 关键趋势特征');
  let featureCount = 0;
  for (const horizon of TREND_HORIZONS) {
    const buckets = selectWindow(snapshot, anchor, horizon.ms, horizon.useHours);
    const stats = summarizeBuckets(buckets);
    if (!stats || stats.bucketCount < 2) continue;
    lines.push(formatFeatureLine(horizon.label, stats));
    featureCount += 1;
  }
  if (featureCount === 0) lines.push('- 归档样本不足，暂无法计算趋势斜率');

  if (!options.compact) {
    lines.push('');
    const useHours = spanMs > 24 * HOUR_MS;
    const source = useHours ? snapshot.hours : snapshot.minutes;
    const compressed = compressBuckets(source.filter((b) => b.sampleCount > 0), 16);
    if (compressed.length > 0) {
      const title = useHours
        ? '### 趋势压缩采样（小时聚合，最多 16 行）'
        : '### 趋势压缩采样（分钟聚合，最多 16 行）';
      lines.push(...trendTableLines(compressed, title));
    }
  }
  return lines.join('\n');
}
