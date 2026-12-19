import type { DashboardSample, MemoryPool } from './parse';

export type GcKind = 'young' | 'old' | 'concurrent' | 'other';
export type PoolRole = 'old' | 'eden' | 'survivor' | 'metaspace' | 'code' | 'ccs' | 'other';

export function classifyCollector(name: string): GcKind {
  const n = name.toLowerCase();
  if (n.includes('concurrent')) return 'concurrent';
  if (n.includes('young') || n.includes('scavenge') || n.includes('copy') || n.includes('parnew') || n.includes('eden')) {
    return 'young';
  }
  if (n.includes('old') || n.includes('full') || n.includes('marksweep') || n.includes('mark sweep') || n.includes('cms') || n.includes('tenured')) {
    return 'old';
  }
  return 'other';
}

export function classifyPool(name: string): PoolRole {
  const n = name.toLowerCase();
  if (n.includes('metaspace')) return 'metaspace';
  if (n.includes('compressed')) return 'ccs';
  if (n.includes('code')) return 'code';
  if (n.includes('eden')) return 'eden';
  if (n.includes('survivor')) return 'survivor';
  if (n.includes('old') || n.includes('tenured')) return 'old';
  return 'other';
}

export function findPool(pools: MemoryPool[], role: PoolRole): MemoryPool | null {
  for (const pool of pools) {
    if (classifyPool(pool.name) === role) return pool;
  }
  return null;
}

export interface CollectorDelta {
  name: string;
  kind: GcKind;
  count: number;
  timeMs: number;
  freqPerMin: number;
  avgMs: number | null;
  timeShare: number;
}

export interface WindowStats {
  windowMs: number;
  sampleCount: number;
  durationMs: number;
  heapUsedAvg: number;
  heapUsedMin: number;
  heapUsedMax: number;
  heapUsedP95: number;
  heapCommittedAvg: number;
  heapCommittedMax: number;
  heapMax: number | null;
  heapPeakRatio: number | null;
  heapMinRatio: number | null;
  allocationRateMBs: number;
  reclaimedRateMBs: number;
  gc: CollectorDelta[];
  gcCount: number;
  gcTimeMs: number;
  gcFreqPerMin: number;
  gcTimeShare: number;
  youngCount: number;
  youngTimeMs: number;
  youngFreqPerMin: number;
  youngAvgMs: number | null;
  youngTimeShare: number;
  oldCount: number;
  oldTimeMs: number;
  oldFreqPerMin: number;
  oldAvgMs: number | null;
  oldTimeShare: number;
  concurrentCount: number;
  hasOldPool: boolean;
  edenUsedMax: number;
  edenCommittedMax: number;
  oldGenUsedStart: number;
  oldGenUsedLast: number;
  oldGenUsedMin: number;
  oldGenUsedMax: number;
  oldGenGrowthMBPerMin: number;
  oldGenMax: number | null;
  oldGenMinRatio: number | null;
  survivorUsedMax: number;
  survivorCommittedMax: number;
  youngCommittedMax: number;
  codeCacheUsedMax: number;
  codeCacheCommittedMax: number;
  ccsUsedMax: number;
  ccsMax: number | null;
  hasMetaspace: boolean;
  metaspaceUsedStart: number;
  metaspaceUsedLast: number;
  metaspaceUsedMax: number;
  metaspaceMax: number | null;
  metaspaceGrowthMBPerMin: number;
  threadCountAvg: number;
  threadCountMax: number;
  threadCountStart: number;
  threadCountLast: number;
  threadCountGrowthPerMin: number;
  runnableMax: number;
  blockedMax: number;
  uptimeMs: number | null;
  javaVersion: string | null;
  firstAt: number;
  lastAt: number;
}

const MIB = 1024 * 1024;

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
  return sorted[idx];
}

function slopePerMinute(points: Array<{ t: number; v: number }>): number {
  if (points.length < 2) return 0;
  const n = points.length;
  let sumX = 0;
  let sumY = 0;
  let sumXY = 0;
  let sumXX = 0;
  const t0 = points[0].t;
  for (const p of points) {
    const x = (p.t - t0) / 1000; // seconds
    sumX += x;
    sumY += p.v;
    sumXY += x * p.v;
    sumXX += x * x;
  }
  const denom = n * sumXX - sumX * sumX;
  if (Math.abs(denom) < 1e-9) return 0;
  const slopePerSecond = (n * sumXY - sumX * sumY) / denom;
  return (slopePerSecond * 60) / MIB; // MiB per minute
}

export function visibleSamples(samples: DashboardSample[], windowMs: number | null): DashboardSample[] {
  if (samples.length === 0) return [];
  if (!windowMs || windowMs <= 0) return samples;
  const last = samples[samples.length - 1];
  const cutoff = last.receivedAt - windowMs;
  let idx = samples.findIndex((s) => s.receivedAt >= cutoff);
  if (idx < 0) return samples.slice(-1);
  if (idx === 0) return samples;
  return samples.slice(idx);
}

export function analyzeWindow(samples: DashboardSample[], windowMs: number): WindowStats | null {
  const visible = visibleSamples(samples, windowMs);
  if (visible.length < 2) return null;
  const first = visible[0];
  const last = visible[visible.length - 1];
  const durationMs = Math.max(1, last.receivedAt - first.receivedAt);
  const minutes = durationMs / 60000;
  const durationSec = durationMs / 1000;
  const n = visible.length;

  let heapSum = 0;
  let heapMin = Infinity;
  let heapMaxUsed = 0;
  let committedSum = 0;
  let committedMax = 0;
  let heapMax: number | null = null;
  let allocBytes = 0;
  let reclaimedBytes = 0;
  let threadSum = 0;
  let threadMax = 0;
  let runnableMax = 0;
  let blockedMax = 0;

  const heapValues: number[] = [];
  let hasOldPool = false;
  let hasMetaspace = false;
  let oldGenMaxCapacity: number | null = null;
  let metaspaceMaxCapacity: number | null = null;
  const oldPoints: Array<{ t: number; v: number }> = [];
  const metaPoints: Array<{ t: number; v: number }> = [];
  let oldSeen = false;
  let oldStart = 0;
  let oldLast = 0;
  let oldMin = Infinity;
  let oldMax = 0;
  let metaSeen = false;
  let metaStart = 0;
  let metaLast = 0;
  let metaMax = 0;
  let edenUsedMax = 0;
  let edenCommittedMax = 0;
  let survivorUsedMax = 0;
  let survivorCommittedMax = 0;
  let codeCacheUsedMax = 0;
  let codeCacheCommittedMax = 0;
  let ccsUsedMax = 0;
  let ccsMaxCapacity: number | null = null;

  for (let i = 0; i < n; i++) {
    const s = visible[i];
    heapValues.push(s.heapUsed);
    heapSum += s.heapUsed;
    if (s.heapUsed < heapMin) heapMin = s.heapUsed;
    if (s.heapUsed > heapMaxUsed) heapMaxUsed = s.heapUsed;
    committedSum += s.heapCommitted;
    if (s.heapCommitted > committedMax) committedMax = s.heapCommitted;
    if (s.heapMax != null && s.heapMax > 0) heapMax = Math.max(heapMax ?? 0, s.heapMax);

    if (i > 0) {
      const delta = s.heapUsed - visible[i - 1].heapUsed;
      if (delta > 0) allocBytes += delta;
      else reclaimedBytes += -delta;
    }

    threadSum += s.threadCount;
    if (s.threadCount > threadMax) threadMax = s.threadCount;
    if (s.runnableCount > runnableMax) runnableMax = s.runnableCount;
    const blocked = s.threadStates.BLOCKED ?? 0;
    if (blocked > blockedMax) blockedMax = blocked;

    const oldPool = findPool(s.heapPools, 'old');
    if (oldPool) {
      hasOldPool = true;
      if (!oldSeen) {
        oldSeen = true;
        oldStart = oldPool.used;
      }
      oldPoints.push({ t: s.receivedAt, v: oldPool.used });
      oldLast = oldPool.used;
      if (oldPool.used < oldMin) oldMin = oldPool.used;
      if (oldPool.used > oldMax) oldMax = oldPool.used;
      if (oldPool.max != null && oldPool.max > 0) oldGenMaxCapacity = Math.max(oldGenMaxCapacity ?? 0, oldPool.max);
    }
    const eden = findPool(s.heapPools, 'eden');
    if (eden) {
      if (eden.used > edenUsedMax) edenUsedMax = eden.used;
      if (eden.total > edenCommittedMax) edenCommittedMax = eden.total;
    }
    const survivor = findPool(s.heapPools, 'survivor');
    if (survivor) {
      if (survivor.used > survivorUsedMax) survivorUsedMax = survivor.used;
      if (survivor.total > survivorCommittedMax) survivorCommittedMax = survivor.total;
    }

    let codeUsed = 0;
    let codeCommitted = 0;
    for (const pool of s.nonheapPools) {
      if (classifyPool(pool.name) === 'code') {
        codeUsed += pool.used;
        codeCommitted += pool.total;
      }
    }
    if (codeUsed > codeCacheUsedMax) codeCacheUsedMax = codeUsed;
    if (codeCommitted > codeCacheCommittedMax) codeCacheCommittedMax = codeCommitted;
    const ccs = findPool(s.nonheapPools, 'ccs');
    if (ccs) {
      if (ccs.used > ccsUsedMax) ccsUsedMax = ccs.used;
      if (ccs.max != null && ccs.max > 0) ccsMaxCapacity = Math.max(ccsMaxCapacity ?? 0, ccs.max);
    }

    const meta = findPool(s.nonheapPools, 'metaspace');
    if (meta) {
      hasMetaspace = true;
      if (!metaSeen) {
        metaSeen = true;
        metaStart = meta.used;
      }
      metaPoints.push({ t: s.receivedAt, v: meta.used });
      metaLast = meta.used;
      if (meta.used > metaMax) metaMax = meta.used;
      if (meta.max != null && meta.max > 0) metaspaceMaxCapacity = Math.max(metaspaceMaxCapacity ?? 0, meta.max);
    }
  }

  if (!Number.isFinite(oldMin)) oldMin = 0;
  if (!Number.isFinite(metaStart)) metaStart = 0;

  const heapSorted = heapValues.slice().sort((a, b) => a - b);
  const heapUsedAvg = heapSum / n;
  const heapUsedP95 = percentile(heapSorted, 0.95);
  const heapCommittedAvg = committedSum / n;

  // Per-collector GC deltas from consecutive samples (cumulative counters).
  const collectorMap = new Map<string, { count: number; timeMs: number }>();
  for (let i = 1; i < n; i++) {
    const prevByName = new Map<string, { count: number; time: number }>();
    for (const g of visible[i - 1].gc) prevByName.set(g.name, { count: g.count, time: g.time });
    for (const g of visible[i].gc) {
      const prev = prevByName.get(g.name);
      if (!prev) continue;
      const dCount = g.count - prev.count;
      const dTime = g.time - prev.time;
      if (dCount < 0 || dTime < 0) continue;
      const entry = collectorMap.get(g.name) ?? { count: 0, timeMs: 0 };
      entry.count += dCount;
      entry.timeMs += dTime;
      collectorMap.set(g.name, entry);
    }
  }

  const gc: CollectorDelta[] = [];
  for (const [name, entry] of collectorMap) {
    const kind = classifyCollector(name);
    gc.push({
      name,
      kind,
      count: entry.count,
      timeMs: entry.timeMs,
      freqPerMin: entry.count / minutes,
      avgMs: entry.count > 0 ? entry.timeMs / entry.count : null,
      timeShare: entry.timeMs / durationMs
    });
  }
  gc.sort((a, b) => b.count - a.count || b.timeMs - a.timeMs);

  const sumKind = (kind: GcKind) => gc.filter((c) => c.kind === kind).reduce((acc, c) => ({ count: acc.count + c.count, timeMs: acc.timeMs + c.timeMs }), { count: 0, timeMs: 0 });
  const young = sumKind('young');
  const old = sumKind('old');
  const concurrent = sumKind('concurrent');
  const other = sumKind('other');
  const gcCount = young.count + old.count + concurrent.count + other.count;
  const gcTimeMs = young.timeMs + old.timeMs + concurrent.timeMs + other.timeMs;

  return {
    windowMs,
    sampleCount: n,
    durationMs,
    heapUsedAvg,
    heapUsedMin: heapMin,
    heapUsedMax: heapMaxUsed,
    heapUsedP95,
    heapCommittedAvg,
    heapCommittedMax: committedMax,
    heapMax,
    heapPeakRatio: heapMax && heapMax > 0 ? heapMaxUsed / heapMax : null,
    heapMinRatio: heapMax && heapMax > 0 ? heapMin / heapMax : null,
    allocationRateMBs: allocBytes / durationSec / MIB,
    reclaimedRateMBs: reclaimedBytes / durationSec / MIB,
    gc,
    gcCount,
    gcTimeMs,
    gcFreqPerMin: gcCount / minutes,
    gcTimeShare: gcTimeMs / durationMs,
    youngCount: young.count,
    youngTimeMs: young.timeMs,
    youngFreqPerMin: young.count / minutes,
    youngAvgMs: young.count > 0 ? young.timeMs / young.count : null,
    youngTimeShare: young.timeMs / durationMs,
    oldCount: old.count,
    oldTimeMs: old.timeMs,
    oldFreqPerMin: old.count / minutes,
    oldAvgMs: old.count > 0 ? old.timeMs / old.count : null,
    oldTimeShare: old.timeMs / durationMs,
    concurrentCount: concurrent.count,
    hasOldPool,
    edenUsedMax,
    edenCommittedMax,
    oldGenUsedStart: hasOldPool ? oldStart : 0,
    oldGenUsedLast: hasOldPool ? oldLast : 0,
    oldGenUsedMin: hasOldPool ? oldMin : 0,
    oldGenUsedMax: hasOldPool ? oldMax : 0,
    oldGenGrowthMBPerMin: hasOldPool ? slopePerMinute(oldPoints) : 0,
    oldGenMax: oldGenMaxCapacity,
    oldGenMinRatio: oldGenMaxCapacity && oldGenMaxCapacity > 0 ? oldMin / oldGenMaxCapacity : null,
    survivorUsedMax,
    survivorCommittedMax,
    youngCommittedMax: edenCommittedMax + survivorCommittedMax,
    codeCacheUsedMax,
    codeCacheCommittedMax,
    ccsUsedMax,
    ccsMax: ccsMaxCapacity,
    hasMetaspace,
    metaspaceUsedStart: hasMetaspace ? metaStart : 0,
    metaspaceUsedLast: hasMetaspace ? metaLast : 0,
    metaspaceUsedMax: hasMetaspace ? metaMax : 0,
    metaspaceMax: metaspaceMaxCapacity,
    metaspaceGrowthMBPerMin: hasMetaspace ? slopePerMinute(metaPoints) : 0,
    threadCountAvg: threadSum / n,
    threadCountMax: threadMax,
    threadCountStart: first.threadCount,
    threadCountLast: last.threadCount,
    threadCountGrowthPerMin: minutes > 0 ? (last.threadCount - first.threadCount) / minutes : 0,
    runnableMax,
    blockedMax,
    uptimeMs: last.runtime.uptime,
    javaVersion: last.runtime.javaVersion,
    firstAt: first.receivedAt,
    lastAt: last.receivedAt
  };
}

export interface PoolSeries {
  timestamps: number[];
  heapUsed: number[];
  heapCommitted: number[];
  heapMax: number | null;
  oldGen: Array<number | null>;
  eden: Array<number | null>;
  survivor: Array<number | null>;
  metaspace: Array<number | null>;
}

export function buildPoolSeries(visible: DashboardSample[]): PoolSeries {
  const timestamps: number[] = [];
  const heapUsed: number[] = [];
  const heapCommitted: number[] = [];
  const oldGen: Array<number | null> = [];
  const eden: Array<number | null> = [];
  const survivor: Array<number | null> = [];
  const metaspace: Array<number | null> = [];
  let heapMax: number | null = null;
  for (const s of visible) {
    timestamps.push(s.receivedAt);
    heapUsed.push(s.heapUsed);
    heapCommitted.push(s.heapCommitted);
    if (s.heapMax != null && s.heapMax > 0) heapMax = Math.max(heapMax ?? 0, s.heapMax);
    oldGen.push(findPool(s.heapPools, 'old')?.used ?? null);
    eden.push(findPool(s.heapPools, 'eden')?.used ?? null);
    survivor.push(findPool(s.heapPools, 'survivor')?.used ?? null);
    metaspace.push(findPool(s.nonheapPools, 'metaspace')?.used ?? null);
  }
  return { timestamps, heapUsed, heapCommitted, heapMax, oldGen, eden, survivor, metaspace };
}

export interface GcEventMarker {
  index: number;
  label: string;
  detail?: string;
  count?: number;
  timeMs?: number;
}

/** Detect GC events between consecutive samples (for chart markers). */
export function buildGcMarkers(samples: DashboardSample[]): GcEventMarker[] {
  const markers: GcEventMarker[] = [];
  for (let i = 1; i < samples.length; i++) {
    const prevByName = new Map(samples[i - 1].gc.map((g) => [g.name, g] as const));
    let young = 0;
    let old = 0;
    let timeDelta = 0;
    for (const g of samples[i].gc) {
      const prev = prevByName.get(g.name);
      if (!prev) continue;
      const dCount = Math.max(0, g.count - prev.count);
      const dTime = Math.max(0, g.time - prev.time);
      if (dCount <= 0 && dTime <= 0) continue;
      const kind = classifyCollector(g.name);
      if (kind === 'young') young += dCount;
      else if (kind === 'old') old += dCount;
      timeDelta += dTime;
    }
    if (young + old > 0) {
      markers.push({
        index: i,
        label: old > 0 ? 'Old GC' : 'GC',
        count: young + old,
        timeMs: timeDelta,
        detail: old > 0 ? '包含老年代 / Full GC' : undefined
      });
    }
  }
  return markers;
}

export interface GcRateSeries {
  timestamps: number[];
  youngPerMin: Array<number | null>;
  oldPerMin: Array<number | null>;
  youngAvgPauseMs: Array<number | null>;
}

/** Rolling per-minute GC rate and average pause for each sample (60s lookback). */
export function buildGcRateSeries(visible: DashboardSample[], lookbackMs = 60_000): GcRateSeries {
  const timestamps: number[] = [];
  const youngPerMin: Array<number | null> = [];
  const oldPerMin: Array<number | null> = [];
  const youngAvgPauseMs: Array<number | null> = [];
  const kindsByName = new Map<string, GcKind>();
  for (const s of visible) {
    for (const g of s.gc) {
      if (!kindsByName.has(g.name)) kindsByName.set(g.name, classifyCollector(g.name));
    }
  }
  let start = 0;
  for (let i = 0; i < visible.length; i++) {
    const cur = visible[i];
    timestamps.push(cur.receivedAt);
    while (start < i && visible[start].receivedAt < cur.receivedAt - lookbackMs) start++;
    const base = visible[start];
    const spanSec = (cur.receivedAt - base.receivedAt) / 1000;
    if (spanSec < 5) {
      youngPerMin.push(null);
      oldPerMin.push(null);
      youngAvgPauseMs.push(null);
      continue;
    }
    const baseByName = new Map<string, { count: number; time: number }>();
    for (const g of base.gc) baseByName.set(g.name, { count: g.count, time: g.time });
    let yCount = 0;
    let yTime = 0;
    let oCount = 0;
    for (const g of cur.gc) {
      const prev = baseByName.get(g.name);
      if (!prev) continue;
      const dCount = Math.max(0, g.count - prev.count);
      const dTime = Math.max(0, g.time - prev.time);
      const kind = kindsByName.get(g.name) ?? 'other';
      if (kind === 'young') {
        yCount += dCount;
        yTime += dTime;
      } else if (kind === 'old') {
        oCount += dCount;
      }
    }
    const perMin = 60 / spanSec;
    youngPerMin.push(yCount * perMin);
    oldPerMin.push(oCount * perMin);
    youngAvgPauseMs.push(yCount > 0 ? yTime / yCount : 0);
  }
  return { timestamps, youngPerMin, oldPerMin, youngAvgPauseMs };
}
