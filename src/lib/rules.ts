import type { WindowStats } from './metrics';
import type { JvmInfo } from './parse';
import { javaMajorVersion } from './parse';
import { formatBytes, formatMs, formatPercent, jvmSize, niceRoundUp, uniqueCollectorNames } from './format';

export type Severity = 'critical' | 'warn' | 'info' | 'ok';
export type Confidence = 'high' | 'medium' | 'low';

export interface Recommendation {
  id: string;
  severity: Severity;
  category: 'heap' | 'young' | 'old' | 'gc' | 'metaspace' | 'flags' | 'health' | 'runtime';
  title: string;
  finding: string;
  evidence: string[];
  suggestion: string;
  flags: string[];
  rationale: string;
  confidence: Confidence;
}

export interface ParsedJvmArgs {
  xmx: number | null;
  xms: number | null;
  maxGcPauseMillis: number | null;
  gc: string | null;
  hasGcLogging: boolean;
  hasHeapDump: boolean;
  raw: string[];
}

const MiB = 1024 * 1024;
const GiB = 1024 * MiB;

export function parseSizeFlag(value: string): number | null {
  const m = value.trim().match(/^(\d+(?:\.\d+)?)([kKmMgGtT]?)[bB]?$/);
  if (!m) return null;
  const n = Number(m[1]);
  if (!Number.isFinite(n) || n <= 0) return null;
  const unit = (m[2] || '').toLowerCase();
  const mult = unit === 'k' ? 1024 : unit === 'm' ? 1024 * 1024 : unit === 'g' ? 1024 ** 3 : unit === 't' ? 1024 ** 4 : 1;
  return Math.round(n * mult);
}

export function parseJvmArgs(args: string[]): ParsedJvmArgs {
  const parsed: ParsedJvmArgs = {
    xmx: null,
    xms: null,
    maxGcPauseMillis: null,
    gc: null,
    hasGcLogging: false,
    hasHeapDump: false,
    raw: args.slice()
  };
  for (const rawArg of args) {
    const arg = rawArg.trim();
    if (!arg) continue;
    if (arg.startsWith('-Xmx')) parsed.xmx = parseSizeFlag(arg.slice(4)) ?? parsed.xmx;
    else if (arg.startsWith('-Xms')) parsed.xms = parseSizeFlag(arg.slice(4)) ?? parsed.xms;
    else if (arg.startsWith('-XX:MaxHeapSize=')) parsed.xmx = parseSizeFlag(arg.slice('-XX:MaxHeapSize='.length)) ?? parsed.xmx;
    else if (arg.startsWith('-XX:InitialHeapSize=')) parsed.xms = parseSizeFlag(arg.slice('-XX:InitialHeapSize='.length)) ?? parsed.xms;
    else if (arg.startsWith('-XX:MaxGCPauseMillis=')) {
      const n = Number(arg.slice('-XX:MaxGCPauseMillis='.length));
      if (Number.isFinite(n) && n > 0) parsed.maxGcPauseMillis = n;
    } else if (arg === '-XX:+UseG1GC') parsed.gc = 'G1';
    else if (arg === '-XX:+UseParallelGC' || arg === '-XX:+UseParallelOldGC') parsed.gc = 'Parallel';
    else if (arg === '-XX:+UseSerialGC') parsed.gc = 'Serial';
    else if (arg === '-XX:+UseZGC' || arg.startsWith('-XX:+UseZGC')) parsed.gc = 'ZGC';
    else if (arg === '-XX:+UseShenandoahGC') parsed.gc = 'Shenandoah';
    else if (arg === '-XX:+UseConcMarkSweepGC') parsed.gc = 'CMS';
    if (arg === '-XX:+HeapDumpOnOutOfMemoryError') parsed.hasHeapDump = true;
    if (arg.startsWith('-Xlog:gc') || arg === '-verbose:gc' || arg === '-XX:+PrintGCDetails' || arg.startsWith('-Xloggc:')) {
      parsed.hasGcLogging = true;
    }
  }
  return parsed;
}

export function detectGcName(stats: WindowStats, args: ParsedJvmArgs, jvmInfo?: JvmInfo | null): string | null {
  if (args.gc) return args.gc;
  const names = [...stats.gc.map((c) => c.name), ...(jvmInfo?.collectors ?? [])].join(' ').toLowerCase();
  if (names.includes('g1')) return 'G1';
  if (names.includes('zgc')) return 'ZGC';
  if (names.includes('shenandoah')) return 'Shenandoah';
  if (names.includes('parnew') || names.includes('concurrentmarksweep') || names.includes('cms')) return 'CMS';
  if (names.includes('ps ') || names.includes('parallel') || names.includes('ps_scavenge') || names.includes('ps_marksweep')) return 'Parallel';
  if (names.includes('marksweepcompact') || names.includes('copy') || names.includes('serial')) return 'Serial';
  return null;
}

function severityRank(s: Severity): number {
  return s === 'critical' ? 0 : s === 'warn' ? 1 : s === 'info' ? 2 : 3;
}

function readBooleanOption(options: Record<string, string>, name: string): boolean | null {
  const raw = (options[name] ?? '').trim().toLowerCase();
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  return null;
}

export function buildRecommendations(
  stats: WindowStats,
  ctx: { jvmInfo?: JvmInfo | null; javaVersion?: string | null } = {}
): Recommendation[] {
  // Require a few samples before making claims (UI shows "采样中" until then).
  if (stats.sampleCount < 8 || stats.durationMs < 15000) return [];

  const recs: Recommendation[] = [];
  const jvmInfo = ctx.jvmInfo ?? null;
  const opts = jvmInfo?.options ?? {};
  const optText = (name: string) => (opts[name] ?? '').trim();
  const optNum = (name: string): number | null => {
    const raw = optText(name);
    if (raw === '') return null;
    const n = Number(raw);
    return Number.isFinite(n) ? n : null;
  };

  const args = parseJvmArgs(jvmInfo?.inputArguments ?? []);
  const javaMajor = javaMajorVersion(stats.javaVersion ?? jvmInfo?.javaVersion ?? null);
  const gcName = detectGcName(stats, args, jvmInfo);
  const isG1 = gcName === 'G1';

  const xmx = args.xmx ?? optNum('MaxHeapSize');
  const xms = args.xms ?? optNum('InitialHeapSize');
  const maxGcPauseMillis = args.maxGcPauseMillis ?? optNum('MaxGCPauseMillis');
  const heapMax = stats.heapMax ?? jvmInfo?.heapMax ?? xmx ?? null;
  const peakRatio = heapMax && heapMax > 0 ? stats.heapUsedMax / heapMax : stats.heapPeakRatio;
  const liveSet = stats.heapUsedMin;
  const peak = stats.heapUsedMax;
  const longEnough = stats.durationMs >= 60_000;
  const youngPeak = stats.edenUsedMax + stats.survivorUsedMax;

  const allCollectorNames = uniqueCollectorNames([
    ...stats.gc.map((c) => c.name),
    ...(jvmInfo?.collectors ?? [])
  ]);
  const youngCollectors = uniqueCollectorNames(stats.gc.filter((c) => c.kind === 'young').map((c) => c.name));
  const oldCollectors = uniqueCollectorNames(stats.gc.filter((c) => c.kind === 'old').map((c) => c.name));
  const youngText = youngCollectors.length > 0 ? youngCollectors.join(' + ') : '窗口内未发生年轻代 GC';
  const oldText = oldCollectors.length > 0 ? oldCollectors.join(' + ') : '窗口内未发生老年代/Full GC';

  let heapTarget: number | null = null;
  if (heapMax && heapMax > 0) {
    heapTarget = niceRoundUp(Math.max(liveSet / 0.65, peak * 1.2, heapMax * 1.15));
  }

  // 1) Heap pressure
  if (heapTarget != null && heapMax != null && peakRatio != null && peakRatio >= 0.75) {
    const severity: Severity = peakRatio >= 0.9 ? 'critical' : 'warn';
    const size = jvmSize(heapTarget);
    recs.push({
      id: 'heap-pressure',
      severity,
      category: 'heap',
      title: '堆内存余量不足',
      finding: '堆峰值已用 ' + formatBytes(peak) + '，达到最大堆 ' + formatBytes(heapMax) + ' 的 ' + formatPercent(peakRatio) + '（P95 使用 ' + formatPercent(stats.heapUsedP95 / heapMax) + '）。',
      evidence: [
        '堆峰值 ' + formatBytes(peak) + ' / 上限 ' + formatBytes(heapMax),
        'GC 后存活集估算 ' + formatBytes(liveSet) + '（占上限 ' + formatPercent(heapMax > 0 ? liveSet / heapMax : null) + '）',
        '分配速率 ≈ ' + stats.allocationRateMBs.toFixed(1) + ' MiB/s'
      ],
      suggestion: '-Xmx' + size + ' -Xms' + size,
      flags: ['-Xmx' + size, '-Xms' + size],
      rationale: '按「存活集不超过堆的 65%」并保留约 20% 峰值余量，目标堆取 ' + formatBytes(heapTarget) + '；同时把 -Xms 设为与 -Xmx 相同可避免运行期扩容停顿。',
      confidence: longEnough ? 'high' : 'medium'
    });
  }

  // 2) Heap over-provisioned (long window, low usage) — conservative info only
  if (
    heapTarget != null &&
    heapMax != null &&
    stats.durationMs >= 180_000 &&
    peakRatio != null &&
    peakRatio <= 0.3 &&
    heapMax > 0 &&
    liveSet / heapMax <= 0.25 &&
    stats.oldCount === 0
  ) {
    const target = niceRoundUp(Math.max(liveSet / 0.5, peak * 1.5, 256 * MiB));
    if (target < heapMax * 0.75) {
      const size = jvmSize(target);
      recs.push({
        id: 'heap-overprovisioned',
        severity: 'info',
        category: 'heap',
        title: '堆上限可能偏大',
        finding: '在 ' + Math.round(stats.durationMs / 60000) + ' 分钟的观测中堆峰值仅占上限 ' + formatPercent(peakRatio) + '，存活集仅 ' + formatBytes(liveSet) + '，期间没有老年代 GC。',
        evidence: [
          '堆峰值 ' + formatBytes(peak) + ' / 上限 ' + formatBytes(heapMax),
          '存活集估算 ' + formatBytes(liveSet),
          '分配速率 ≈ ' + stats.allocationRateMBs.toFixed(1) + ' MiB/s'
        ],
        suggestion: '若实例内存紧张，可评估将 -Xmx/-Xms 下调到约 ' + formatBytes(target) + '（-Xmx' + size + ' -Xms' + size + '）',
        flags: ['-Xmx' + size, '-Xms' + size],
        rationale: '堆上限明显大于实际需求时会占用更多物理内存并可能延长 Full GC 停顿。下调前应保留 ≥2× 存活集和 ≥1.5× 峰值余量，并在预发环境用业务高峰复测；本建议仅作评估，置信度较低。',
        confidence: 'low'
      });
    }
  }

  // 3) -Xms / -Xmx alignment
  if (xmx != null && (xms == null || xms < xmx * 0.9)) {
    const size = jvmSize(xmx);
    recs.push({
      id: 'xms-xmx',
      severity: 'info',
      category: 'flags',
      title: '-Xms 小于 -Xmx',
      finding: '当前 -Xmx=' + formatBytes(xmx) + '，-Xms ' + (xms != null ? '=' + formatBytes(xms) : '未显式设置') + '，堆可能在运行期多次扩容/收缩。',
      evidence: ['-Xmx ' + formatBytes(xmx), xms != null ? '-Xms ' + formatBytes(xms) : '-Xms 未设置'],
      suggestion: '-Xms' + size + ' -Xmx' + size,
      flags: ['-Xms' + size, '-Xmx' + size],
      rationale: '把初始堆与最大堆设为一致，可以消除运行期堆扩容引起的额外停顿和内存抖动，是线上服务的常见基线配置。',
      confidence: 'high'
    });
  } else if (xmx == null && heapMax != null && heapMax > 0) {
    const size = jvmSize(heapMax);
    recs.push({
      id: 'xmx-explicit',
      severity: 'info',
      category: 'flags',
      title: '建议显式指定堆大小',
      finding: '未在启动参数或生效参数中检测到 -Xmx / -Xms（当前最大堆 ' + formatBytes(heapMax) + ' 来自运行时 MXBean）。',
      evidence: ['当前最大堆 ' + formatBytes(heapMax), '启动参数与 vmoption 中均无显式 MaxHeapSize / InitialHeapSize'],
      suggestion: '-Xms' + size + ' -Xmx' + size,
      flags: ['-Xms' + size, '-Xmx' + size],
      rationale: '显式设置 -Xms/-Xmx 可以避免依赖 JVM 默认堆推导（受物理内存和容器限制影响），让容量规划确定且可复现。',
      confidence: 'medium'
    });
  }

  // 4) Young GC frequency
  if (stats.youngCount > 0 && stats.youngFreqPerMin >= 20 && stats.durationMs >= 30000) {
    const targetYoung = niceRoundUp(Math.max(youngPeak * 1.5, peak * 0.15, 64 * MiB));
    const youngSize = jvmSize(targetYoung);
    const currentNewPercent = optNum('G1NewSizePercent');
    const g1Flags = currentNewPercent != null && currentNewPercent >= 20
      ? ['-Xmn' + youngSize]
      : ['-XX:G1NewSizePercent=20', '-XX:G1MaxNewSizePercent=40'];
    const flags = isG1 ? g1Flags : ['-Xmn' + youngSize];
    const evidence: string[] = [
      'Young GC：' + stats.youngCount + ' 次 / 窗口，均停顿 ' + formatMs(stats.youngAvgMs ?? null) + '，占窗口 ' + formatPercent(stats.youngTimeShare),
      'Eden 峰值使用 ' + formatBytes(stats.edenUsedMax) + (stats.edenCommittedMax > 0 ? '（已提交 ' + formatBytes(stats.edenCommittedMax) + '）' : ''),
      '分配速率 ≈ ' + stats.allocationRateMBs.toFixed(1) + ' MiB/s（按 Σ|Δheap| / 时间估算）'
    ];
    if (isG1 && currentNewPercent != null) evidence.push('当前 -XX:G1NewSizePercent=' + currentNewPercent + '（默认 5，G1MaxNewSizePercent 默认 60）');
    if (!isG1) {
      const newRatio = optNum('NewRatio');
      if (newRatio != null) evidence.push('当前 -XX:NewRatio=' + newRatio + '（老年代:新生代，默认 2）');
      const newSize = optNum('NewSize');
      if (newSize != null) evidence.push('当前 -XX:NewSize=' + formatBytes(newSize));
    }
    recs.push({
      id: 'young-gc-frequent',
      severity: stats.youngFreqPerMin >= 30 ? 'warn' : 'info',
      category: 'young',
      title: '年轻代 GC 过于频繁（新生代偏小）',
      finding: '年轻代 GC 频率约 ' + stats.youngFreqPerMin.toFixed(1) + ' 次/分钟，平均停顿 ' + formatMs(stats.youngAvgMs ?? null) + '；分配速率约 ' + stats.allocationRateMBs.toFixed(1) + ' MiB/s。',
      evidence,
      suggestion: isG1
        ? '-XX:G1NewSizePercent=20 -XX:G1MaxNewSizePercent=40（让 G1 给新生代更大占比；也可用 -Xmn' + youngSize + ' 固定新生代大小）'
        : '-Xmn' + youngSize + '（或 -XX:NewRatio=2）',
      flags,
      rationale: '年轻代 GC 过频通常说明 Eden 相对于分配速率偏小。适当增大新生代能降低回收次数；但单次停顿会随之增长，需要和停顿目标一起权衡。G1 推荐用 G1NewSizePercent/G1MaxNewSizePercent 调整占比而非直接 -Xmn（会关闭 G1 的自适应新生代大小）。',
      confidence: 'medium'
    });
  }

  // 5) Young / Old ratio configuration imbalance
  if (!isG1) {
    const newRatio = optNum('NewRatio');
    if (newRatio != null && stats.youngCount > 0 && stats.youngFreqPerMin >= 10) {
      if (newRatio >= 4) {
        recs.push({
          id: 'young-old-ratio',
          severity: newRatio >= 6 && stats.youngFreqPerMin >= 30 ? 'warn' : 'info',
          category: 'young',
          title: '新生代占比偏小（NewRatio 偏大）',
          finding: '当前 -XX:NewRatio=' + newRatio + '（老年代:新生代），新生代仅约占堆的 ' + formatPercent(1 / (newRatio + 1)) + '；年轻代 GC 约 ' + stats.youngFreqPerMin.toFixed(1) + ' 次/分钟。',
          evidence: [
            '-XX:NewRatio=' + newRatio + '（默认 2，即新生代约 1/3）',
            'Young GC 频率 ' + stats.youngFreqPerMin.toFixed(1) + ' 次/分，均停顿 ' + formatMs(stats.youngAvgMs ?? null),
            stats.oldGenMax != null ? '老年代容量 ' + formatBytes(stats.oldGenMax) : '老年代容量未知'
          ],
          suggestion: '-XX:NewRatio=2（或 3，对应新生代约占堆 1/3 ~ 1/4）',
          flags: ['-XX:NewRatio=2'],
          rationale: 'NewRatio 越大新生代越小、年轻代 GC 越频繁。对于分配速率较高的服务，把 NewRatio 调小到 2~3 可明显降低年轻代 GC 次数；调整后要复测年轻代停顿是否仍满足要求。',
          confidence: 'medium'
        });
      } else if (newRatio <= 1 && (stats.youngAvgMs ?? 0) >= 50) {
        recs.push({
          id: 'young-old-ratio',
          severity: 'info',
          category: 'young',
          title: '新生代占比偏大（NewRatio 偏小）',
          finding: '当前 -XX:NewRatio=' + newRatio + '（新生代约占堆的 ' + formatPercent(1 / (newRatio + 1)) + '），年轻代平均停顿 ' + formatMs(stats.youngAvgMs ?? null) + '。',
          evidence: ['-XX:NewRatio=' + newRatio + '（默认 2）', 'Young GC 均停顿 ' + formatMs(stats.youngAvgMs ?? null)],
          suggestion: '-XX:NewRatio=3（缩小新生代以降低单次年轻代停顿）',
          flags: ['-XX:NewRatio=3'],
          rationale: '新生代过大会拉长单次复制停顿。若停顿偏高而老年代尚有余量，可适当调大 NewRatio 缩小新生代，以更高的 GC 频率换取更低单次停顿。',
          confidence: 'low'
        });
      }
    }
  } else {
    const curYoungShare = optNum('G1NewSizePercent');
    if (curYoungShare != null && curYoungShare >= 40 && (stats.youngAvgMs ?? 0) >= 100) {
      recs.push({
        id: 'young-old-ratio',
        severity: 'info',
        category: 'young',
        title: 'G1 新生代占比较高，需关注停顿',
        finding: '当前 -XX:G1NewSizePercent=' + curYoungShare + '，年轻代平均停顿 ' + formatMs(stats.youngAvgMs ?? null) + '。',
        evidence: ['-XX:G1NewSizePercent=' + curYoungShare + '（默认 5）', 'Young GC 均停顿 ' + formatMs(stats.youngAvgMs ?? null)],
        suggestion: '可将 -XX:G1NewSizePercent 调低到 20 左右，或设置 -XX:MaxGCPauseMillis 目标让 G1 自适应缩小新生代',
        flags: ['-XX:G1NewSizePercent=20'],
        rationale: 'G1 在停顿目标内自适应选择新生代大小；G1NewSizePercent 过高会拉长单次 Young GC。',
        confidence: 'medium'
      });
    }
  }

  // 6) Young pause high
  if (stats.youngCount > 0 && stats.youngAvgMs != null && stats.youngAvgMs >= 50) {
    const explicitTarget = maxGcPauseMillis;
    const needsLowerTarget = explicitTarget == null || stats.youngAvgMs > explicitTarget * 0.9;
    if (needsLowerTarget) {
      const desired = Math.min(200, Math.max(30, Math.round((stats.youngAvgMs * 0.6) / 10) * 10));
      const flags = isG1
        ? ['-XX:MaxGCPauseMillis=' + desired]
        : ['-XX:+UseG1GC', '-XX:MaxGCPauseMillis=' + desired];
      recs.push({
        id: 'young-pause-high',
        severity: stats.youngAvgMs >= 100 ? 'warn' : 'info',
        category: 'young',
        title: '年轻代 GC 平均停顿偏高',
        finding: '年轻代 GC 平均停顿 ' + formatMs(stats.youngAvgMs) + '（' + stats.youngCount + ' 次）。',
        evidence: [
          'Young GC 平均停顿 ' + formatMs(stats.youngAvgMs) + '，频率 ' + stats.youngFreqPerMin.toFixed(1) + ' 次/分',
          explicitTarget != null ? '当前停顿目标 -XX:MaxGCPauseMillis=' + explicitTarget + ' ms' : '未显式设置 -XX:MaxGCPauseMillis（G1 默认 200 ms）'
        ],
        suggestion: isG1
          ? '-XX:MaxGCPauseMillis=' + desired + '（配合 -XX:G1NewSizePercent 控制新生代下限）'
          : '-XX:+UseG1GC -XX:MaxGCPauseMillis=' + desired + ' 或适当缩小 -Xmn',
        flags,
        rationale: '如果停顿主要来自年轻代回收，可先设一个停顿目标（G1 默认 200 ms）让收集器自适应缩小 Eden；非 G1 收集器可考虑切换到 G1。',
        confidence: 'medium'
      });
    }
  }

  // 7) G1 pause target too tight (over-collecting)
  if (
    isG1 &&
    maxGcPauseMillis != null &&
    maxGcPauseMillis <= 100 &&
    stats.youngCount > 0 &&
    stats.youngFreqPerMin >= 30 &&
    stats.youngAvgMs != null &&
    stats.youngAvgMs < maxGcPauseMillis * 0.7
  ) {
    const raised = maxGcPauseMillis <= 50 ? 200 : 150;
    recs.push({
      id: 'gc-pause-target-tight',
      severity: 'info',
      category: 'gc',
      title: 'G1 停顿目标过紧导致过度回收',
      finding: 'G1 停顿目标为 ' + maxGcPauseMillis + ' ms，但年轻代实际平均停顿仅 ' + formatMs(stats.youngAvgMs) + '，同时 GC 频率高达 ' + stats.youngFreqPerMin.toFixed(1) + ' 次/分钟。',
      evidence: [
        '-XX:MaxGCPauseMillis=' + maxGcPauseMillis + ' ms',
        'Young GC 均停顿 ' + formatMs(stats.youngAvgMs) + '，频率 ' + stats.youngFreqPerMin.toFixed(1) + ' 次/分',
        'GC 时间占比 ' + formatPercent(stats.gcTimeShare)
      ],
      suggestion: '-XX:MaxGCPauseMillis=' + raised + '（放宽目标以减少过度回收；除非有明确延迟 SLA 要求）',
      flags: ['-XX:MaxGCPauseMillis=' + raised],
      rationale: '把 G1 停顿目标设得过低会让 G1 不断缩小 Eden、提高 GC 频率，反而增加总停顿与 CPU 消耗。如果实际停顿远低于目标且频率很高，说明目标可以适当放宽。',
      confidence: 'medium'
    });
  }

  // 8) GC time share high (throughput)
  if (stats.durationMs >= 30000 && stats.gcTimeShare >= 0.05) {
    const severe = stats.gcTimeShare >= 0.1;
    const flags: string[] = [];
    if (heapTarget != null && heapMax != null && (peakRatio ?? 0) >= 0.6) {
      const size = jvmSize(heapTarget);
      flags.push('-Xmx' + size, '-Xms' + size);
    }
    recs.push({
      id: 'gc-time-share-high',
      severity: severe ? 'critical' : 'warn',
      category: 'gc',
      title: 'GC 总耗时占比偏高',
      finding: '窗口内 GC 总耗时占 ' + formatPercent(stats.gcTimeShare) + '（' + formatMs(stats.gcTimeMs) + ' / ' + Math.round(stats.durationMs / 1000) + ' 秒），GC 共 ' + stats.gcCount + ' 次。',
      evidence: [
        'GC 时间占比 ' + formatPercent(stats.gcTimeShare) + '（经验阈值：<5% 健康，>10% 需重点优化）',
        'Young GC ' + stats.youngCount + ' 次 / ' + formatMs(stats.youngTimeMs) + '，Old/Full GC ' + stats.oldCount + ' 次 / ' + formatMs(stats.oldTimeMs),
        '分配速率 ≈ ' + stats.allocationRateMBs.toFixed(1) + ' MiB/s'
      ],
      suggestion: flags.length > 0
        ? flags.join(' ') + '（并优先处理年轻代/老年代相关建议）'
        : '优先处理年轻代 GC 频率/停顿与老年代 Full GC 相关建议；必要时增大堆',
      flags,
      rationale: 'GC 总耗时占比过高意味着应用吞吐被 GC 挤占。常见根因是堆/新生代偏小或存在频繁 Full GC；应结合具体的年轻代与老年代规则逐项调整后复测。',
      confidence: longEnough ? 'high' : 'medium'
    });
  }

  // 9) Old / Full GC
  if (stats.oldCount > 0 || stats.oldTimeShare >= 0.02) {
    const severe = stats.oldFreqPerMin >= 2 || (stats.oldAvgMs ?? 0) >= 500 || stats.oldTimeShare >= 0.05;
    const flags: string[] = [];
    if (heapTarget != null && heapMax != null && ((peakRatio ?? 0) >= 0.55 || (stats.oldGenMinRatio ?? 0) >= 0.6)) {
      const size = jvmSize(heapTarget);
      flags.push('-Xmx' + size, '-Xms' + size);
    }
    if (isG1) flags.push('-XX:InitiatingHeapOccupancyPercent=35');
    else if (gcName === 'CMS' || gcName === 'Serial' || gcName === 'Parallel') flags.push('-XX:+UseG1GC');
    recs.push({
      id: 'old-gc',
      severity: severe ? 'critical' : 'warn',
      category: 'old',
      title: '出现老年代 / Full GC',
      finding: '检测到老年代/Full GC ' + stats.oldCount + ' 次，平均停顿 ' + formatMs(stats.oldAvgMs ?? null) + '，频率 ' + stats.oldFreqPerMin.toFixed(2) + ' 次/分钟，占窗口时间 ' + formatPercent(stats.oldTimeShare) + '。',
      evidence: [
        'Old/Full GC：' + stats.oldCount + ' 次，平均停顿 ' + formatMs(stats.oldAvgMs ?? null) + '，总耗时 ' + formatMs(stats.oldTimeMs),
        '老年代使用 ' + formatBytes(stats.oldGenUsedMin) + ' ~ ' + formatBytes(stats.oldGenUsedMax) + (stats.oldGenMax ? '（容量 ' + formatBytes(stats.oldGenMax) + '）' : ''),
        'GC 后存活集估算 ' + formatBytes(liveSet) + (peakRatio != null ? '，峰值占上限 ' + formatPercent(peakRatio) : '')
      ],
      suggestion: flags.length > 0 ? flags.join(' ') : '适当增大 -Xmx 并观察老年代在 Full GC 后是否回落',
      flags,
      rationale: '老年代回收通常伴随较长停顿。若 Full GC 后老年代占用仍接近容量上限，说明存活集接近堆上限，应增大堆；G1 下可把 InitiatingHeapOccupancyPercent 从默认 45 调低到 35，让并发标记更早开始，避免晋升失败触发 Full GC。' + (stats.oldGenMinRatio != null && stats.oldGenMinRatio >= 0.7 ? ' 当前 Full GC 后老年代仍占容量 ' + formatPercent(stats.oldGenMinRatio) + '，存活集偏大。' : ''),
      confidence: 'high'
    });
  }

  // 10) Old gen continuous growth without old GC
  if (stats.hasOldPool && stats.oldCount === 0 && stats.durationMs >= 60000 && stats.oldGenGrowthMBPerMin >= 1) {
    const deltaBytes = stats.oldGenUsedLast - stats.oldGenUsedStart;
    const growthRatio = stats.oldGenMax && stats.oldGenMax > 0 ? deltaBytes / stats.oldGenMax : null;
    if (deltaBytes > 4 * MiB && (growthRatio == null || growthRatio >= 0.05)) {
      const flags: string[] = [];
      if (isG1) flags.push('-XX:InitiatingHeapOccupancyPercent=35');
      recs.push({
        id: 'old-gen-growth',
        severity: 'warn',
        category: 'old',
        title: '老年代持续增长（窗口内无老年代 GC）',
        finding: '老年代从 ' + formatBytes(stats.oldGenUsedStart) + ' 增长到 ' + formatBytes(stats.oldGenUsedLast) + '（约 ' + stats.oldGenGrowthMBPerMin.toFixed(1) + ' MiB/分钟），期间未发生老年代 GC。',
        evidence: [
          '老年代曲线斜率 ' + stats.oldGenGrowthMBPerMin.toFixed(1) + ' MiB/分钟，窗口净增长 ' + formatBytes(deltaBytes),
          stats.oldGenMax ? '老年代容量 ' + formatBytes(stats.oldGenMax) + (growthRatio != null ? '，净增长占 ' + formatPercent(growthRatio) : '') : '老年代容量未知',
          '分配速率 ≈ ' + stats.allocationRateMBs.toFixed(1) + ' MiB/s'
        ],
        suggestion: flags.length > 0 ? flags.join(' ') + '（并开启 OOM 现场保护，排查对象晋升/泄漏）' : '开启 HeapDumpOnOutOfMemoryError 并排查对象晋升/内存泄漏；确认存活集增长后再增大 -Xmx',
        flags,
        rationale: '老年代只涨不降可能是对象晋升过快或内存泄漏。G1 可降低 InitiatingHeapOccupancyPercent 让并发标记更早启动；同时建议结合 OOM 保护规则保留现场。若后续出现老年代 GC 且回收后仍不下降，再排查泄漏或增大 -Xmx。',
        confidence: 'medium'
      });
    }
  }

  // 11) Survivor pressure
  if (
    stats.survivorCommittedMax > 0 &&
    stats.durationMs >= 60000 &&
    stats.survivorUsedMax / stats.survivorCommittedMax >= 0.9 &&
    (stats.oldGenGrowthMBPerMin >= 1 || stats.oldCount > 0)
  ) {
    recs.push({
      id: 'survivor-pressure',
      severity: 'info',
      category: 'young',
      title: 'Survivor 区接近满载',
      finding: 'Survivor 峰值使用 ' + formatBytes(stats.survivorUsedMax) + '，占已提交 ' + formatBytes(stats.survivorCommittedMax) + ' 的 ' + formatPercent(stats.survivorUsedMax / stats.survivorCommittedMax) + '，同时老年代在增长/发生回收。',
      evidence: [
        'Survivor used/committed 峰值比 ' + formatPercent(stats.survivorUsedMax / stats.survivorCommittedMax),
        '老年代增长 ' + stats.oldGenGrowthMBPerMin.toFixed(1) + ' MiB/分钟，Old GC ' + stats.oldCount + ' 次'
      ],
      suggestion: '-XX:TargetSurvivorRatio=90（默认 50，提高 Survivor 使用上限减少提前晋升）；必要时评估 -XX:MaxTenuringThreshold=15',
      flags: ['-XX:TargetSurvivorRatio=90'],
      rationale: 'Survivor 区长期接近满载会使对象更早晋升到老年代，推高老年代增长与 Full GC 风险。提高 TargetSurvivorRatio 可让 Survivor 更充分地被利用；若因大对象直接进入老年代，则需从业务分配侧排查。',
      confidence: 'low'
    });
  }

  // 12) Metaspace
  if (stats.hasMetaspace) {
    const metaDelta = stats.metaspaceUsedLast - stats.metaspaceUsedStart;
    const growing = stats.durationMs >= 60000 && stats.metaspaceGrowthMBPerMin >= 2 && metaDelta >= 8 * MiB;
    const nearLimit = stats.metaspaceMax != null && stats.metaspaceMax > 0 && stats.metaspaceUsedMax / stats.metaspaceMax >= 0.85;
    if (growing || nearLimit) {
      const target = niceRoundUp(Math.max(stats.metaspaceUsedMax * 1.5, 256 * MiB));
      const size = jvmSize(target);
      recs.push({
        id: 'metaspace',
        severity: 'warn',
        category: 'metaspace',
        title: nearLimit ? 'Metaspace 已接近上限' : 'Metaspace 持续增长',
        finding: nearLimit
          ? 'Metaspace 峰值 ' + formatBytes(stats.metaspaceUsedMax) + '，达到上限 ' + formatBytes(stats.metaspaceMax) + ' 的 ' + formatPercent(stats.metaspaceUsedMax / (stats.metaspaceMax ?? 1)) + '。'
          : 'Metaspace 从 ' + formatBytes(stats.metaspaceUsedStart) + ' 增长到 ' + formatBytes(stats.metaspaceUsedLast) + '（约 ' + stats.metaspaceGrowthMBPerMin.toFixed(1) + ' MiB/分钟）。',
        evidence: [
          'Metaspace 使用 ' + formatBytes(stats.metaspaceUsedStart) + ' → ' + formatBytes(stats.metaspaceUsedLast) + '（峰值 ' + formatBytes(stats.metaspaceUsedMax) + '）',
          stats.metaspaceGrowthMBPerMin >= 0.1 ? '增长斜率 ' + stats.metaspaceGrowthMBPerMin.toFixed(1) + ' MiB/分钟' : '窗口内无显著增长',
          stats.metaspaceMax != null ? 'Metaspace 上限 ' + formatBytes(stats.metaspaceMax) : '未设置 -XX:MaxMetaspaceSize（无上限）'
        ],
        suggestion: '-XX:MaxMetaspaceSize=' + size + '（并持续观察是否回落）',
        flags: ['-XX:MaxMetaspaceSize=' + size],
        rationale: 'Metaspace 无上限时持续增长最终会耗尽本机内存；设置一个合理上限可以更早暴露问题。若 Metaspace 只涨不降，需要排查类加载器泄漏（动态类生成、反复部署等）。',
        confidence: 'medium'
      });
    }
  }

  // 13) Compressed Class Space
  if (stats.ccsMax != null && stats.ccsMax > 0 && stats.ccsUsedMax / stats.ccsMax >= 0.8) {
    const target = niceRoundUp(Math.max(stats.ccsMax * 2, 512 * MiB));
    recs.push({
      id: 'compressed-class-space',
      severity: 'info',
      category: 'metaspace',
      title: 'Compressed Class Space 接近上限',
      finding: 'Compressed Class Space 峰值 ' + formatBytes(stats.ccsUsedMax) + '，占上限 ' + formatBytes(stats.ccsMax) + ' 的 ' + formatPercent(stats.ccsUsedMax / stats.ccsMax) + '。',
      evidence: [
        'CCS 峰值使用 ' + formatBytes(stats.ccsUsedMax) + ' / ' + formatBytes(stats.ccsMax),
        '默认 -XX:CompressedClassSpaceSize=1g（保留在元空间预留范围内）'
      ],
      suggestion: '-XX:CompressedClassSpaceSize=' + jvmSize(target) + '（或 -XX:MaxMetaspaceSize 一并检查）',
      flags: ['-XX:CompressedClassSpaceSize=' + jvmSize(target)],
      rationale: '大量动态代理/类定义会推高 Compressed Class Space 占用；接近默认上限时会触发元空间相关 GC 或 OOM。显式调大该项需同时为 Metaspace 预留足够内存。',
      confidence: 'medium'
    });
  }

  // 14) Code cache
  if (stats.codeCacheCommittedMax > 0 && stats.codeCacheUsedMax / stats.codeCacheCommittedMax >= 0.85) {
    const target = niceRoundUp(Math.max(stats.codeCacheUsedMax * 1.6, 256 * MiB));
    recs.push({
      id: 'codecache',
      severity: 'info',
      category: 'metaspace',
      title: 'CodeCache 接近已提交上限',
      finding: 'CodeHeap 合计使用 ' + formatBytes(stats.codeCacheUsedMax) + '，占已提交 ' + formatBytes(stats.codeCacheCommittedMax) + ' 的 ' + formatPercent(stats.codeCacheUsedMax / stats.codeCacheCommittedMax) + '。',
      evidence: [
        'CodeHeap used/committed ' + formatBytes(stats.codeCacheUsedMax) + ' / ' + formatBytes(stats.codeCacheCommittedMax),
        '默认 -XX:ReservedCodeCacheSize=240m（-XX:+UseTieredCompilation 时）'
      ],
      suggestion: '-XX:ReservedCodeCacheSize=' + jvmSize(target) + '（并保持 -XX:+UseTieredCompilation）',
      flags: ['-XX:ReservedCodeCacheSize=' + jvmSize(target)],
      rationale: 'CodeCache 用满后 JIT 编译会被关闭（GC 日志中可见 CodeCache is full），导致应用性能骤降。调大 CodeCache 前请确认不是类生成过多/重复编译导致。',
      confidence: 'medium'
    });
  }

  // 15) GC collector choice (young + old combination)
  if (gcName === 'CMS') {
    recs.push({
      id: 'gc-collector-choice',
      severity: 'warn',
      category: 'gc',
      title: 'CMS 已废弃，建议迁移到 G1',
      finding: '当前收集器组合：新生代 ' + youngText + '，老年代 ' + oldText + '（ParNew + CMS）。CMS 在 JDK 9 已标记废弃、JDK 14 移除。' + (javaMajor != null ? '当前 Java ' + javaMajor + '。' : ''),
      evidence: ['当前收集器：' + allCollectorNames.join('、'), 'CMS 已于 JDK 14 移除'],
      suggestion: '-XX:+UseG1GC -XX:MaxGCPauseMillis=200（G1 用 G1 Young Generation + G1 Old Generation 统一管理两代）',
      flags: ['-XX:+UseG1GC', '-XX:MaxGCPauseMillis=200'],
      rationale: 'G1 以可预期的停顿目标替代 CMS，并在 JDK 9 之后成为默认收集器。迁移前需确认已有参数无 G1 不兼容项（可通过 GC 日志与复测确认）。',
      confidence: 'high'
    });
  } else if (gcName === 'Serial') {
    const heavy = (heapMax != null && heapMax >= 2 * GiB) || (stats.youngAvgMs ?? 0) >= 30 || stats.oldCount > 0 || stats.threadCountMax >= 100;
    recs.push({
      id: 'gc-collector-choice',
      severity: heavy ? 'warn' : 'info',
      category: 'gc',
      title: 'Serial 收集器仅适合小堆 / 单核',
      finding: '当前收集器组合：新生代 ' + youngText + '，老年代 ' + oldText + '（Serial 的 Copy + MarkSweepCompact 均为单线程）。' + (heavy ? '当前堆规模/停顿/并发已不太适合单线程回收。' : ''),
      evidence: [
        '当前收集器：' + allCollectorNames.join('、'),
        '堆上限 ' + (heapMax ? formatBytes(heapMax) : '未知') + '，Young 均停顿 ' + formatMs(stats.youngAvgMs ?? null) + '，Old GC ' + stats.oldCount + ' 次',
        javaMajor != null ? 'Java 版本：' + javaMajor : 'Java 版本未知'
      ],
      suggestion: '-XX:+UseG1GC -XX:MaxGCPauseMillis=200（或用 -XX:+UseParallelGC 走 PS Scavenge 新生代 + PS MarkSweep 老年代，换取更高吞吐）',
      flags: heavy ? ['-XX:+UseG1GC', '-XX:MaxGCPauseMillis=200'] : [],
      rationale: 'Serial 没有并行回收能力，适合堆小于约 2 GB 或单核/客户端场景；服务端请至少使用 Parallel 或 G1。',
      confidence: 'medium'
    });
  } else if (gcName === 'Parallel') {
    const pauseIssue = stats.oldCount > 0 || (stats.youngAvgMs ?? 0) >= 50;
    recs.push({
      id: 'gc-collector-choice',
      severity: 'info',
      category: 'gc',
      title: 'Parallel 收集器：吞吐优先、停顿较长',
      finding: '当前收集器组合：新生代 ' + youngText + '，老年代 ' + oldText + '（PS Scavenge + PS MarkSweep）。观测到 Young 均停顿 ' + formatMs(stats.youngAvgMs ?? null) + '，Old/Full GC ' + stats.oldCount + ' 次' + (pauseIssue ? '，停顿已较明显。' : '。'),
      evidence: [
        '当前收集器：' + allCollectorNames.join('、'),
        'Young 均停顿 ' + formatMs(stats.youngAvgMs ?? null) + '，Old/Full GC ' + stats.oldCount + ' 次'
      ],
      suggestion: pauseIssue
        ? '若对延迟敏感，建议 -XX:+UseG1GC -XX:MaxGCPauseMillis=200（G1 Young/Old 统一管理两代）；否则可保留 Parallel（-XX:+UseParallelGC）并调整新生代/堆大小'
        : '可保留 -XX:+UseParallelGC；重点关注新生代比例与堆余量',
      flags: pauseIssue ? ['-XX:+UseG1GC', '-XX:MaxGCPauseMillis=200'] : [],
      rationale: 'Parallel 在 JDK 8 是默认收集器，吞吐表现好但没有停顿目标控制；若 P99 延迟重要或单次停顿偏大，G1 更合适。',
      confidence: 'medium'
    });
  } else if (gcName === 'G1') {
    recs.push({
      id: 'gc-collector-choice',
      severity: 'info',
      category: 'gc',
      title: 'G1 收集器组合合理',
      finding: '当前收集器组合：新生代 ' + youngText + '，老年代 ' + oldText + '（G1 Young Generation 负责 Young/Mixed 回收，G1 Old Generation 负责 Full GC，G1 Concurrent GC 为并发标记）。G1 是 JDK 9+ 的默认通用选择。',
      evidence: [
        '当前收集器：' + allCollectorNames.join('、'),
        'Young 均停顿 ' + formatMs(stats.youngAvgMs ?? null) + '，Old/Full GC ' + stats.oldCount + ' 次，停顿目标 ' + (maxGcPauseMillis != null ? maxGcPauseMillis + ' ms' : '默认 200 ms')
      ],
      suggestion: '保持 -XX:+UseG1GC；按需微调 -XX:MaxGCPauseMillis / -XX:G1NewSizePercent / -XX:InitiatingHeapOccupancyPercent',
      flags: [],
      rationale: 'G1 不需要分别指定新生代与老年代收集器：它用同一组 region 动态划分 Eden/Survivor/Old，并以 -XX:MaxGCPauseMillis 为目标自适应调整。若 JDK 17+ 且需要极低停顿（约 <10 ms）可另行评估 ZGC。',
      confidence: 'high'
    });
  } else if (gcName === 'ZGC' || gcName === 'Shenandoah') {
    recs.push({
      id: 'gc-collector-choice',
      severity: 'info',
      category: 'gc',
      title: gcName + ' 已是低停顿收集器',
      finding: '当前收集器：' + (allCollectorNames.length > 0 ? allCollectorNames.join('、') : gcName) + '（统一管理新生代/老年代，并发回收）。',
      evidence: ['当前收集器：' + allCollectorNames.join('、'), 'Young 均停顿 ' + formatMs(stats.youngAvgMs ?? null) + '，GC 时间占比 ' + formatPercent(stats.gcTimeShare)],
      suggestion: '保持当前收集器；重点关注 CPU 与内存开销，以及在业务峰值下的停顿表现',
      flags: [],
      rationale: gcName + ' 以极低停顿为目标，通常无需再分别调整新生代/老年代收集器；注意其吞吐与额外内存开销。',
      confidence: 'medium'
    });
  } else {
    recs.push({
      id: 'gc-collector-choice',
      severity: 'info',
      category: 'gc',
      title: '未能识别当前 GC 收集器',
      finding: '当前收集器名：' + (allCollectorNames.length > 0 ? allCollectorNames.join('、') : '未获取到') + '。',
      evidence: ['收集器列表：' + (allCollectorNames.join('、') || '空'), javaMajor != null ? 'Java 版本：' + javaMajor : 'Java 版本未知'],
      suggestion: (javaMajor != null && javaMajor >= 9 ? '-XX:+UseG1GC -XX:MaxGCPauseMillis=200' : '-XX:+UseParallelGC（吞吐优先）或 -XX:+UseG1GC（延迟优先）') + ' 作为基线',
      flags: javaMajor != null && javaMajor >= 9 ? ['-XX:+UseG1GC', '-XX:MaxGCPauseMillis=200'] : [],
      rationale: '默认建议：JDK 9+ 使用 G1；JDK 8 若以吞吐优先可用 Parallel（PS Scavenge 新生代 + PS MarkSweep 老年代），若延迟敏感则用 G1（G1 Young/Old）。',
      confidence: 'low'
    });
  }

  // 16) ZGC evaluation for pause-sensitive G1 / JDK 17+
  if (isG1 && javaMajor != null && javaMajor >= 17 && ((maxGcPauseMillis != null && maxGcPauseMillis <= 50) || (stats.oldAvgMs ?? 0) >= 200)) {
    const flags = javaMajor >= 21 ? ['-XX:+UseZGC', '-XX:+ZGenerational'] : ['-XX:+UseZGC'];
    recs.push({
      id: 'gc-zgc-eval',
      severity: 'info',
      category: 'gc',
      title: '可评估 ZGC（超低停顿）',
      finding: '当前 G1 在 JDK ' + javaMajor + ' 上，停顿目标 ' + (maxGcPauseMillis != null ? maxGcPauseMillis + ' ms' : '默认 200 ms') + '，老年代/Full GC 均停顿 ' + formatMs(stats.oldAvgMs ?? null) + '；若业务对延迟极敏感可评估 ZGC。',
      evidence: ['Java ' + javaMajor + ' 支持 ZGC', '当前停顿目标/表现：' + (maxGcPauseMillis != null ? maxGcPauseMillis + ' ms' : '默认') + '，Old 均停顿 ' + formatMs(stats.oldAvgMs ?? null)],
      suggestion: flags.join(' ') + '（JDK 21+ 使用分代 ZGC；切换前评估吞吐与内存开销）',
      flags,
      rationale: 'ZGC 是并发回收器，停顿基本与堆大小无关，适合大堆与低延迟场景；代价是额外 CPU/内存开销与略低吞吐。切换后仍需复测并观察 GC 频率/停顿。',
      confidence: 'medium'
    });
  }

  // 17) G1 region size for large heaps
  if (isG1 && heapMax != null && heapMax >= 16 * GiB && optText('G1HeapRegionSize') === '') {
    const region = heapMax >= 64 * GiB ? '32m' : heapMax >= 32 * GiB ? '16m' : '8m';
    recs.push({
      id: 'g1-region-size',
      severity: 'info',
      category: 'gc',
      title: '大堆 G1 建议显式设置 Region 大小',
      finding: '堆上限 ' + formatBytes(heapMax) + '，未显式设置 -XX:G1HeapRegionSize；G1 会根据堆大小自动推导 region（1m~32m，2 的幂），大堆下大对象（Humongous）更容易触发额外回收。',
      evidence: ['堆上限 ' + formatBytes(heapMax), 'G1HeapRegionSize 未显式设置'],
      suggestion: '-XX:G1HeapRegionSize=' + region + '（2 的幂，范围 1m~32m；Humongous 阈值为 region/2）',
      flags: ['-XX:G1HeapRegionSize=' + region],
      rationale: 'Region 越大，Humongous 对象的阈值越高、跨 region 的大对象分配越少；但过大的 region 会降低空闲 region 的分配弹性，建议从 8m/16m 起步并结合业务大对象大小（如 2MB~16MB 数组）验证。',
      confidence: 'low'
    });
  }

  // 18) OOM dump protection
  if (!args.hasHeapDump && readBooleanOption(opts, 'HeapDumpOnOutOfMemoryError') !== true) {
    recs.push({
      id: 'oom-dump',
      severity: 'info',
      category: 'flags',
      title: '未开启 OOM 现场保护',
      finding: '未检测到 -XX:+HeapDumpOnOutOfMemoryError；发生 OOM 时将无法保留堆现场用于事后分析。',
      evidence: ['启动参数中无 -XX:+HeapDumpOnOutOfMemoryError', 'vmoption 中 HeapDumpOnOutOfMemoryError=' + (optText('HeapDumpOnOutOfMemoryError') || '未获取到')],
      suggestion: '-XX:+HeapDumpOnOutOfMemoryError -XX:HeapDumpPath=./java_pid%p.hprof（容器环境可追加 -XX:+ExitOnOutOfMemoryError 让编排系统及时重启）',
      flags: ['-XX:+HeapDumpOnOutOfMemoryError', '-XX:HeapDumpPath=./java_pid%p.hprof'],
      rationale: 'HeapDumpOnOutOfMemoryError 只在 OOM 时写一次堆转储，正常运行时零成本；它是排查内存泄漏与容量不足最关键的现场证据。',
      confidence: 'high'
    });
  }

  // 19) Thread growth
  if (stats.durationMs >= 60000 && stats.threadCountGrowthPerMin >= 5 && stats.threadCountLast - stats.threadCountStart >= 20) {
    recs.push({
      id: 'thread-growth',
      severity: stats.threadCountGrowthPerMin >= 10 ? 'warn' : 'info',
      category: 'runtime',
      title: '线程数持续增长',
      finding: '线程数从 ' + stats.threadCountStart + ' 增至 ' + stats.threadCountLast + '（约 +' + stats.threadCountGrowthPerMin.toFixed(1) + ' 个/分钟，峰值 ' + stats.threadCountMax + '；RUNNABLE 峰值 ' + stats.runnableMax + '，BLOCKED 峰值 ' + stats.blockedMax + '）。',
      evidence: [
        '线程数：' + stats.threadCountStart + ' → ' + stats.threadCountLast + '（峰值 ' + stats.threadCountMax + '）',
        'RUNNABLE 峰值 ' + stats.runnableMax + '，BLOCKED 峰值 ' + stats.blockedMax
      ],
      suggestion: '先排查线程池/连接池/定时任务的创建与回收（线程泄漏）；若线程数长期 >500 且栈内存成为压力，可评估将 -Xss 从默认 1MB 降到 256k~512k（需验证递归深度）',
      flags: [],
      rationale: '线程数持续增长通常与未复用/未关闭的线程池或阻塞任务有关，会连带推高栈内存和上下文切换开销；-Xss 调整只能缓解栈内存占用，不能替代泄漏排查。',
      confidence: 'medium'
    });
  }

  // 20) GC logging
  if (!args.hasGcLogging) {
    const jdk9 = javaMajor != null && javaMajor >= 9;
    let flags: string[] = [];
    let suggestion: string;
    if (javaMajor == null) {
      suggestion = 'JDK 9+：-Xlog:gc*:file=gc.log:time,uptime,level,tags:filecount=5,filesize=20M；JDK 8：-XX:+PrintGCDetails -XX:+PrintGCDateStamps -Xloggc:gc.log';
    } else if (jdk9) {
      flags = ['-Xlog:gc*:file=gc.log:time,uptime,level,tags:filecount=5,filesize=20M'];
      suggestion = flags[0];
    } else {
      flags = ['-XX:+PrintGCDetails', '-XX:+PrintGCDateStamps', '-Xloggc:gc.log'];
      suggestion = flags.join(' ');
    }
    recs.push({
      id: 'gc-logging',
      severity: 'info',
      category: 'flags',
      title: '开启 GC 日志以获得单次 GC 细节',
      finding: '未检测到 GC 日志参数。当前通过 Arthas dashboard 只能得到各收集器的累计次数/耗时，无法得到单次 GC 的最大停顿与回收前后各分代占用。',
      evidence: ['dashboard 采样仅提供累计 collectionCount / collectionTime', javaMajor != null ? 'Java 版本：' + javaMajor : 'Java 版本未知'],
      suggestion,
      flags,
      rationale: '打开 GC 日志后，后续可直接分析单次 GC 停顿分布、回收前后 Eden/Old 占用与晋升速率，调优建议会更精确（本工具当前版本仍以 dashboard 结构化采样为主）。',
      confidence: 'high'
    });
  }

  const hasProblems = recs.some((r) => r.severity === 'critical' || r.severity === 'warn');
  if (!hasProblems) {
    recs.push({
      id: 'healthy',
      severity: 'ok',
      category: 'health',
      title: '观测窗口内堆与 GC 表现健康',
      finding: '共 ' + stats.gcCount + ' 次 GC（约 ' + stats.gcFreqPerMin.toFixed(1) + ' 次/分），平均停顿 ' + formatMs(stats.gcCount > 0 ? stats.gcTimeMs / stats.gcCount : null) + '，GC 时间占比 ' + formatPercent(stats.gcTimeShare) + '；堆峰值占上限 ' + formatPercent(peakRatio) + '。',
      evidence: [
        'Young GC ' + stats.youngCount + ' 次，Old GC ' + stats.oldCount + ' 次',
        '堆使用 ' + formatBytes(stats.heapUsedMin) + ' ~ ' + formatBytes(stats.heapUsedMax) + (heapMax ? ' / ' + formatBytes(heapMax) : ''),
        '分配速率 ≈ ' + stats.allocationRateMBs.toFixed(1) + ' MiB/s，线程数峰值 ' + stats.threadCountMax
      ],
      suggestion: '保持当前参数；业务量变化后继续观察。',
      flags: [],
      rationale: '在本次观测窗口内未发现堆余量不足、GC 频繁或老年代回收等需要调整的信号。',
      confidence: 'high'
    });
  }

  return recs.sort((a, b) => severityRank(a.severity) - severityRank(b.severity));
}
