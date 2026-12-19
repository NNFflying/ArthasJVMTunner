import type { DashboardSample, JvmInfo } from './parse';
import { analyzeWindow, classifyCollector, findPool, type WindowStats, type GcKind } from './metrics';
import type { Recommendation, Severity } from './rules';
import { buildTrendDigestSection, type TrendSnapshot } from './trend';
import { formatBytes, formatDuration, formatMs, formatPercent, formatClock, prettyCollectorName, uniqueCollectorNames } from './format';

export const WINDOWS: Array<{ label: string; ms: number }> = [
  { label: '1 分钟', ms: 60_000 },
  { label: '5 分钟', ms: 300_000 },
  { label: '15 分钟', ms: 900_000 }
];

export interface DigestInput {
  samples: DashboardSample[];
  jvmInfo: JvmInfo | null;
  recommendations: Recommendation[];
  target: { pid: number; name: string; baseUrl: string };
  /** Optional long-running multi-resolution trend archive (bounded summary). */
  trend?: TrendSnapshot;
}

/** Hard caps so AI prompts stay bounded even after hours/days of monitoring. */
export const MAX_DIGEST_CHARS = 9000;
export const MAX_DELTA_DIGEST_CHARS = 5000;

function clampDigest(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const marker = '\n\n…（分析包已按 AI 长度上限截断，保留前 ' + maxChars + ' 字符）';
  return text.slice(0, Math.max(0, maxChars - marker.length)) + marker;
}

const MiB = 1024 * 1024;

function severityLabel(s: Severity): string {
  return s === 'critical' ? '严重' : s === 'warn' ? '警告' : s === 'ok' ? '健康' : '提示';
}

function mib(bytes: number | null | undefined, digits = 1): string {
  if (bytes == null || !Number.isFinite(bytes)) return '—';
  return (bytes / MiB).toFixed(digits);
}

function gcKindTotals(gc: Array<{ name: string; count: number; time: number }>): Record<GcKind, { count: number; time: number }> {
  const out: Record<GcKind, { count: number; time: number }> = {
    young: { count: 0, time: 0 },
    old: { count: 0, time: 0 },
    concurrent: { count: 0, time: 0 },
    other: { count: 0, time: 0 }
  };
  for (const g of gc) {
    const kind = classifyCollector(g.name);
    out[kind].count += g.count;
    out[kind].time += g.time;
  }
  return out;
}

interface MinuteBucket {
  minute: number;
  sampleCount: number;
  heapAvg: number;
  heapMax: number;
  oldAvg: number;
  edenAvg: number;
  metaAvg: number;
  youngGc: number;
  oldGc: number;
  gcTimeMs: number;
}

function buildMinuteBuckets(samples: DashboardSample[]): MinuteBucket[] {
  const map = new Map<number, DashboardSample[]>();
  for (const s of samples) {
    const key = Math.floor(s.receivedAt / 60_000) * 60_000;
    const arr = map.get(key);
    if (arr) arr.push(s);
    else map.set(key, [s]);
  }
  const keys = [...map.keys()].sort((a, b) => a - b);
  const buckets: MinuteBucket[] = [];
  for (const key of keys) {
    const list = map.get(key)!;
    let heapSum = 0;
    let heapMax = 0;
    let oldSum = 0;
    let oldCount = 0;
    let edenSum = 0;
    let edenCount = 0;
    let metaSum = 0;
    let metaCount = 0;
    for (const s of list) {
      heapSum += s.heapUsed;
      if (s.heapUsed > heapMax) heapMax = s.heapUsed;
      const oldPool = findPool(s.heapPools, 'old');
      if (oldPool) {
        oldSum += oldPool.used;
        oldCount++;
      }
      const eden = findPool(s.heapPools, 'eden');
      if (eden) {
        edenSum += eden.used;
        edenCount++;
      }
      const meta = findPool(s.nonheapPools, 'metaspace');
      if (meta) {
        metaSum += meta.used;
        metaCount++;
      }
    }
    let youngGc = 0;
    let oldGc = 0;
    let gcTimeMs = 0;
    for (let i = 1; i < list.length; i++) {
      const prevByName = new Map(list[i - 1].gc.map((g) => [g.name, g] as const));
      for (const g of list[i].gc) {
        const prev = prevByName.get(g.name);
        if (!prev) continue;
        const dCount = g.count - prev.count;
        const dTime = g.time - prev.time;
        if (dCount < 0 || dTime < 0) continue;
        const kind = classifyCollector(g.name);
        if (kind === 'young') youngGc += dCount;
        else if (kind === 'old') oldGc += dCount;
        gcTimeMs += dTime;
      }
    }
    buckets.push({
      minute: key,
      sampleCount: list.length,
      heapAvg: heapSum / list.length,
      heapMax,
      oldAvg: oldCount > 0 ? oldSum / oldCount : 0,
      edenAvg: edenCount > 0 ? edenSum / edenCount : 0,
      metaAvg: metaCount > 0 ? metaSum / metaCount : 0,
      youngGc,
      oldGc,
      gcTimeMs
    });
  }
  return buckets;
}

/** Pick up to maxCount representative samples: heap peaks, GC activity and evenly spaced ones. */
function pickRepresentativeSamples(samples: DashboardSample[], maxCount = 10): DashboardSample[] {
  if (samples.length <= maxCount) return samples.slice();
  const picked = new Set<number>();
  const add = (idx: number) => {
    if (idx >= 0 && idx < samples.length) picked.add(idx);
  };
  // Peaks of heap used and old gen used.
  let peakIdx = 0;
  let oldPeakIdx = 0;
  let oldPeak = -1;
  for (let i = 0; i < samples.length; i++) {
    if (samples[i].heapUsed > samples[peakIdx].heapUsed) peakIdx = i;
    const oldPool = findPool(samples[i].heapPools, 'old');
    if (oldPool && oldPool.used > oldPeak) {
      oldPeak = oldPool.used;
      oldPeakIdx = i;
    }
  }
  add(peakIdx);
  add(oldPeakIdx);
  // First samples where each collector's cumulative count advances (GC moments).
  const seen = new Map<string, number>();
  for (let i = 0; i < samples.length && picked.size < maxCount - 4; i++) {
    for (const g of samples[i].gc) {
      const prev = seen.get(g.name);
      if (prev == null) {
        seen.set(g.name, g.count);
      } else if (g.count > prev) {
        seen.set(g.name, g.count);
        add(i);
      }
    }
  }
  // Evenly spaced fill.
  const step = Math.max(1, Math.floor(samples.length / (maxCount + 1)));
  for (let i = 0; i < samples.length && picked.size < maxCount; i += step) add(i);
  for (let i = samples.length - 1; i >= 0 && picked.size < maxCount; i--) add(i);
  return [...picked].sort((a, b) => a - b).slice(0, maxCount).map((i) => samples[i]);
}

export function buildDigestMarkdown(input: DigestInput): string {
  const { samples, jvmInfo, recommendations, target } = input;
  const lines: string[] = [];
  const first = samples[0];
  const last = samples[samples.length - 1];
  const spanMs = first && last ? last.receivedAt - first.receivedAt : 0;
  const latest = last ?? null;

  lines.push('# JVM 调优分析包');
  lines.push('');
  lines.push('- 生成时间：' + new Date().toLocaleString('zh-CN'));
  lines.push('- 目标进程：PID ' + target.pid + ' · ' + target.name + ' · ' + target.baseUrl);
  lines.push('- 采样：' + samples.length + ' 个样本，覆盖 ' + formatDuration(spanMs) + '（' + (first ? formatClock(first.receivedAt) : '—') + ' ~ ' + (last ? formatClock(last.receivedAt) : '—') + '），约 1 样本/秒');
  lines.push('');

  lines.push('## 1. 运行时与当前 JVM 参数');
  const rt = latest?.runtime;
  lines.push('- Java 版本：' + (rt?.javaVersion ?? jvmInfo?.javaVersion ?? '未知'));
  lines.push('- OS：' + [rt?.osName, rt?.osVersion].filter(Boolean).join(' ') + ' · CPU 核数：' + (rt?.processors ?? '—'));
  lines.push('- 进程运行时长：' + formatDuration(rt?.uptime ?? null));
  const args = jvmInfo?.inputArguments ?? [];
  lines.push('- 当前 JVM 参数：' + (args.length > 0 ? '`' + args.join(' ') + '`' : '未获取到显式参数（jvm 命令未返回或未执行）'));
  const options = jvmInfo?.options ?? {};
  const optionNames = ['MaxHeapSize', 'InitialHeapSize', 'NewSize', 'MaxNewSize', 'NewRatio', 'SurvivorRatio', 'MaxTenuringThreshold', 'MaxGCPauseMillis', 'G1NewSizePercent', 'G1MaxNewSizePercent', 'InitiatingHeapOccupancyPercent', 'G1HeapRegionSize', 'MaxMetaspaceSize', 'MetaspaceSize', 'ReservedCodeCacheSize', 'CompressedClassSpaceSize', 'HeapDumpOnOutOfMemoryError'];
  const optionExcerpt = optionNames
    .filter((n) => options[n] !== undefined && String(options[n]).trim() !== '')
    .map((n) => {
      const raw = String(options[n]);
      const isSize = /Size$/.test(n) && /^\d+$/.test(raw);
      return n + '=' + (isSize ? formatBytes(Number(raw)) : raw);
    });
  lines.push('- 生效参数（vmoption 摘录）：' + (optionExcerpt.length > 0 ? optionExcerpt.join(', ') : '未获取到 vmoption 数据'));
  const collectorNames = uniqueCollectorNames([...(latest?.gc.map((g) => g.name) ?? []), ...(jvmInfo?.collectors ?? [])]);
  lines.push('- GC 收集器：' + (collectorNames.length > 0 ? collectorNames.map((n) => n + '(' + classifyCollector(n) + ')').join('、') : '未知'));
  const youngCols = [...new Set((latest?.gc ?? []).filter((g) => classifyCollector(g.name) === 'young').map((g) => prettyCollectorName(g.name)))];
  const oldCols = [...new Set((latest?.gc ?? []).filter((g) => classifyCollector(g.name) === 'old').map((g) => prettyCollectorName(g.name)))];
  lines.push('- 收集器组合：新生代 ' + (youngCols.length > 0 ? youngCols.join(' + ') : '窗口内未发生年轻代 GC') + ' · 老年代 ' + (oldCols.length > 0 ? oldCols.join(' + ') : '窗口内未发生老年代/Full GC'));
  lines.push('');

  lines.push('## 2. 关键指标（按时间窗口）');
  lines.push('| 窗口 | 样本 | 堆峰值/上限 | 堆均值 | 存活集估算 | 分配速率 MiB/s | 年轻GC 次/分 (均停顿) | 老年代GC 次/分 (均停顿) | GC时间占比 | 老年代增长 MiB/min | Meta增长 MiB/min |');
  lines.push('| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |');
  for (const w of WINDOWS) {
    const st = analyzeWindow(samples, w.ms);
    if (!st) {
      lines.push('| ' + w.label + ' | 样本不足 | — | — | — | — | — | — | — | — | — |');
      continue;
    }
    lines.push(
      '| ' + w.label +
      ' | ' + st.sampleCount +
      ' | ' + mib(st.heapUsedMax) + ' / ' + (st.heapMax ? mib(st.heapMax) : '未知') +
      ' | ' + mib(st.heapUsedAvg) +
      ' | ' + mib(st.heapUsedMin) +
      ' | ' + st.allocationRateMBs.toFixed(1) +
      ' | ' + st.youngFreqPerMin.toFixed(1) + ' (' + (st.youngAvgMs != null ? st.youngAvgMs.toFixed(1) + ' ms' : '—') + ')' +
      ' | ' + st.oldFreqPerMin.toFixed(2) + ' (' + (st.oldAvgMs != null ? st.oldAvgMs.toFixed(1) + ' ms' : '—') + ')' +
      ' | ' + formatPercent(st.gcTimeShare) +
      ' | ' + st.oldGenGrowthMBPerMin.toFixed(1) +
      ' | ' + st.metaspaceGrowthMBPerMin.toFixed(1) + ' |'
    );
  }
  lines.push('');

  lines.push('## 3. 本地规则引擎初步结论');
  if (recommendations.length === 0) {
    lines.push('- （样本不足，尚未得出结论）');
  } else {
    for (const rec of recommendations) {
      lines.push('- [' + severityLabel(rec.severity) + '] ' + rec.title + '（置信度 ' + rec.confidence + '）');
      lines.push('  - 现象：' + rec.finding);
      if (rec.evidence.length > 0) lines.push('  - 证据：' + rec.evidence.join('；'));
      lines.push('  - 建议：' + rec.suggestion);
    }
  }
  lines.push('');

  lines.push('## 4. 每分钟聚合趋势');
  lines.push('| 分钟 | 样本 | 堆均值 MiB | 堆峰值 MiB | 老年代均值 MiB | Eden 均值 MiB | Meta 均值 MiB | 年轻GC次 | 老年代GC次 | GC耗时 ms |');
  lines.push('| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |');
  const buckets = buildMinuteBuckets(samples);
  const trimmedBuckets = buckets.length > 30 ? buckets.slice(-30) : buckets;
  for (const b of trimmedBuckets) {
    const d = new Date(b.minute);
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    lines.push(
      '| ' + hh + ':' + mm + ' | ' + b.sampleCount + ' | ' + mib(b.heapAvg) + ' | ' + mib(b.heapMax) + ' | ' + mib(b.oldAvg) + ' | ' + mib(b.edenAvg) + ' | ' + mib(b.metaAvg) + ' | ' + b.youngGc + ' | ' + b.oldGc + ' | ' + b.gcTimeMs + ' |'
    );
  }
  lines.push('');

  lines.push('## 5. 代表性样本（最多 10 条）');
  lines.push('| 时间 | 堆已用 MiB | 已提交 MiB | 老年代 MiB | Eden MiB | Survivor MiB | Meta MiB | GC 累计 count/timeMs |');
  lines.push('| --- | --- | --- | --- | --- | --- | --- | --- |');
  for (const s of pickRepresentativeSamples(samples, 10)) {
    const gcText = s.gc.map((g) => prettyCollectorName(g.name) + '=' + g.count + '/' + g.time + 'ms').join('; ');
    lines.push(
      '| ' + formatClock(s.receivedAt) + ' | ' + mib(s.heapUsed) + ' | ' + mib(s.heapCommitted) + ' | ' +
      mib(findPool(s.heapPools, 'old')?.used ?? null) + ' | ' + mib(findPool(s.heapPools, 'eden')?.used ?? null) + ' | ' +
      mib(findPool(s.heapPools, 'survivor')?.used ?? null) + ' | ' + mib(findPool(s.nonheapPools, 'metaspace')?.used ?? null) + ' | ' + gcText + ' |'
    );
  }
  lines.push('');

  const trendSection = buildTrendDigestSection(input.trend);
  if (trendSection) {
    lines.push(trendSection);
    lines.push('');
  }

  return clampDigest(lines.join('\n'), MAX_DIGEST_CHARS);
}

export interface DeltaDigestInput extends DigestInput {
  /** receivedAt of the last successfully analyzed sample, or null when unknown. */
  sinceAt: number | null;
}

function compactWindowLine(label: string, stats: WindowStats | null): string {
  if (!stats) return '- ' + label + '：样本不足';
  return (
    '- ' + label + '：样本 ' + stats.sampleCount +
    '，堆均值/峰值 ' + mib(stats.heapUsedAvg) + '/' + mib(stats.heapUsedMax) + ' MiB' +
    '，分配速率 ' + stats.allocationRateMBs.toFixed(1) + ' MiB/s' +
    '，年轻 GC ' + stats.youngFreqPerMin.toFixed(1) + ' 次/分（均停顿 ' + (stats.youngAvgMs != null ? stats.youngAvgMs.toFixed(1) + ' ms' : '—') + '）' +
    '，老年代 GC ' + stats.oldFreqPerMin.toFixed(2) + ' 次/分（均停顿 ' + (stats.oldAvgMs != null ? stats.oldAvgMs.toFixed(1) + ' ms' : '—') + '）' +
    '，GC 时间占比 ' + formatPercent(stats.gcTimeShare) +
    '，老年代增长 ' + stats.oldGenGrowthMBPerMin.toFixed(1) + ' MiB/min' +
    '，Meta 增长 ' + stats.metaspaceGrowthMBPerMin.toFixed(1) + ' MiB/min'
  );
}

/**
 * Compact follow-up digest: current snapshot + change window since the previous AI
 * analysis + current local rule conclusions. The previous assistant answer is supplied
 * by the backend conversation context, so the full historical digest is not resent.
 */
export function buildDeltaDigestMarkdown(input: DeltaDigestInput): string {
  const { samples, jvmInfo, recommendations, target, sinceAt } = input;
  const lines: string[] = [];
  const last = samples[samples.length - 1] ?? null;
  const deltaSamples = sinceAt != null ? samples.filter((s) => s.receivedAt > sinceAt) : samples.slice(-60);
  const deltaFirst = deltaSamples[0];
  const deltaLast = deltaSamples[deltaSamples.length - 1];
  const deltaSpanMs = deltaFirst && deltaLast ? deltaLast.receivedAt - deltaFirst.receivedAt : 0;
  const deltaStats = deltaSamples.length >= 2 ? analyzeWindow(deltaSamples, 0) : null;
  const lastMinuteStats = samples.length >= 2 ? analyzeWindow(samples, 60_000) : null;
  const totalSpanMs = samples.length >= 2 ? samples[samples.length - 1].receivedAt - samples[0].receivedAt : 0;

  lines.push('# JVM 调优增量分析包');
  lines.push('');
  lines.push('- 生成时间：' + new Date().toLocaleString('zh-CN'));
  lines.push('- 目标进程：PID ' + target.pid + ' · ' + target.name + ' · ' + target.baseUrl);
  lines.push('- 上次分析基准：' + (sinceAt != null ? new Date(sinceAt).toLocaleTimeString('zh-CN') : '未知（首次或重连后）'));
  lines.push(
    '- 新增样本：' + deltaSamples.length + ' 个' +
    (deltaSamples.length > 0
      ? '，覆盖 ' + formatDuration(deltaSpanMs) + '（' + formatClock(deltaFirst.receivedAt) + ' ~ ' + formatClock(deltaLast.receivedAt) + '）'
      : '') +
    '；当前会话累计 ' + samples.length + ' 个样本，总覆盖 ' + formatDuration(totalSpanMs)
  );
  lines.push('');

  lines.push('## 1. 当前快照');
  if (last) {
    const oldPool = findPool(last.heapPools, 'old');
    const eden = findPool(last.heapPools, 'eden');
    const survivor = findPool(last.heapPools, 'survivor');
    const meta = findPool(last.nonheapPools, 'metaspace');
    const heapMax = last.heapMax ?? jvmInfo?.heapMax ?? null;
    lines.push(
      '- 堆已用/已提交/上限：' + mib(last.heapUsed) + ' / ' + mib(last.heapCommitted) + ' / ' + mib(heapMax) + ' MiB' +
      '；Old ' + mib(oldPool?.used ?? null) + ' · Eden ' + mib(eden?.used ?? null) + ' · Survivor ' + mib(survivor?.used ?? null) + ' · Meta ' + mib(meta?.used ?? null) + ' MiB' +
      '；线程 ' + last.threadCount + '（RUNNABLE ' + last.runnableCount + '）'
    );
    lines.push('- 累计 GC：' + last.gc.map((g) => prettyCollectorName(g.name) + '=' + g.count + '/' + g.time + 'ms').join('; '));
  } else {
    lines.push('- 暂无样本');
  }
  const args = jvmInfo?.inputArguments ?? [];
  lines.push('- 当前 JVM 参数：' + (args.length > 0 ? '`' + args.join(' ') + '`' : '未获取到显式参数'));
  const collectorNames = uniqueCollectorNames([...(last?.gc.map((g) => g.name) ?? []), ...(jvmInfo?.collectors ?? [])]);
  lines.push('- GC 收集器：' + (collectorNames.length > 0 ? collectorNames.map((n) => n + '(' + classifyCollector(n) + ')').join('、') : '未知'));
  lines.push('');

  lines.push('## 2. 变化窗口（自上次分析以来）');
  lines.push(compactWindowLine('新增样本窗口', deltaStats));
  lines.push(compactWindowLine('最近 1 分钟', lastMinuteStats));
  lines.push('');

  lines.push('## 3. 当前本地规则引擎初步结论');
  if (recommendations.length === 0) {
    lines.push('- （样本不足，尚未得出结论）');
  } else {
    for (const rec of recommendations) {
      lines.push('- [' + severityLabel(rec.severity) + '] ' + rec.title + '（置信度 ' + rec.confidence + '）：' + rec.suggestion);
    }
  }
  lines.push('');

  const trendSection = buildTrendDigestSection(input.trend, { compact: true });
  if (trendSection) {
    lines.push(trendSection);
    lines.push('');
  }

  return clampDigest(lines.join('\n'), MAX_DELTA_DIGEST_CHARS);
}

export function buildReportMarkdown(input: DigestInput, aiRaw: string | null, aiModel: string | null): string {
  const digest = buildDigestMarkdown(input);
  const parts: string[] = [];
  parts.push('# JVM Tuner 调优报告');
  parts.push('');
  parts.push('> 由 JVM Tuner 自动生成：结构化采样 → 本地指标聚合 → 规则引擎诊断' + (aiRaw ? ' → AI 辅助分析' : '') + '。');
  parts.push('');
  parts.push(digest);
  if (aiRaw) {
    parts.push('## 6. AI 分析结果' + (aiModel ? '（' + aiModel + '）' : ''));
    parts.push('');
    parts.push(aiRaw);
    parts.push('');
  }
  return parts.join('\n');
}
