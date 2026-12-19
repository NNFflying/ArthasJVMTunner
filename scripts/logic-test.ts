import { analyzeWindow, buildGcMarkers, buildGcRateSeries, classifyCollector, type WindowStats } from '../src/lib/metrics';
import { buildRecommendations, parseJvmArgs, parseSizeFlag } from '../src/lib/rules';
import { buildDeltaDigestMarkdown, buildDigestMarkdown, buildReportMarkdown, MAX_DELTA_DIGEST_CHARS, MAX_DIGEST_CHARS } from '../src/lib/digest';
import { TrendArchive, MAX_TREND_HOURS, MAX_TREND_MINUTES } from '../src/lib/trend';
import { parseAiAdvice, isAiConfigured, buildAiDeltaUserPrompt, buildAiUserPrompt } from '../src/lib/ai';
import { jvmSize, niceRoundUp, formatBytes, formatPercent, formatMs, prettyCollectorName, prettyPoolName, uniqueCollectorNames } from '../src/lib/format';
import type { DashboardSample, JvmInfo, MemoryPool } from '../src/lib/parse';

const MiB = 1024 * 1024;

interface GenOpts {
  count: number;
  stepMs?: number;
  startAt?: number;
  heapMax?: number;
  heapStart?: number;
  heapPeak?: number;
  /** 每个样本（或每个周期）的年轻代回收设置 */
  youngGcEveryN?: number;
  youngGcTimeMs?: number;
  oldGcEveryN?: number;
  oldGcTimeMs?: number;
  edenUsed?: (i: number) => number;
  oldUsed?: (i: number) => number;
  metaUsed?: (i: number) => number;
  oldMax?: number;
  metaMax?: number | null;
  survivorUsed?: number;
  survivorCommitted?: number;
  codeCacheUsed?: number;
  codeCacheCommitted?: number;
  ccsUsed?: number;
  ccsMax?: number | null;
  threadStart?: number;
  threadEnd?: number;
  gcNames?: { young?: string; old?: string; concurrent?: string };
}

function pool(name: string, used: number, total: number, max: number | null): MemoryPool {
  return { name, used, total, max };
}

function makeSamples(opts: GenOpts): DashboardSample[] {
  const step = opts.stepMs ?? 1000;
  const start = opts.startAt ?? 1_700_000_000_000;
  const heapMax = opts.heapMax ?? 2 * 1024 * MiB;
  const out: DashboardSample[] = [];
  let youngCount = 0;
  let youngTime = 0;
  let oldCount = 0;
  let oldTime = 0;
  let lastYoungAt = -1;
  let lastOldAt = -1;
  for (let i = 0; i < opts.count; i++) {
    const t = start + i * step;
    const youngPeriod = opts.youngGcEveryN ?? 10;
    const youngCycle = i % youngPeriod;
    if (opts.youngGcEveryN && youngCycle === 0 && i > 0) {
      youngCount++;
      youngTime += opts.youngGcTimeMs ?? 5;
      lastYoungAt = i;
    }
    const oldPeriod = opts.oldGcEveryN ?? 0;
    if (oldPeriod > 0 && i % oldPeriod === 0 && i > 0 && lastOldAt !== i) {
      oldCount++;
      oldTime += opts.oldGcTimeMs ?? 400;
      lastOldAt = i;
    }
    const heapStart = opts.heapStart ?? 500 * MiB;
    const heapPeak = opts.heapPeak ?? 900 * MiB;
    let heapUsed: number;
    if (opts.youngGcEveryN && youngPeriod > 0 && i > 0) {
      const frac = youngCycle === 0 ? 0 : youngCycle / youngPeriod;
      heapUsed = heapStart + (heapPeak - heapStart) * frac;
    } else if (opts.youngGcEveryN && youngPeriod > 0 && i === 0) {
      heapUsed = heapStart;
    } else {
      heapUsed = heapStart + ((heapPeak - heapStart) * i) / Math.max(1, opts.count - 1);
    }
    const oldUsed = opts.oldUsed ? opts.oldUsed(i) : 300 * MiB;
    const edenUsed = opts.edenUsed ? opts.edenUsed(i) : Math.max(0, heapUsed - oldUsed);
    const metaUsed = opts.metaUsed ? opts.metaUsed(i) : 100 * MiB;
    const survivorUsed = opts.survivorUsed ?? 20 * MiB;
    const survivorCommitted = opts.survivorCommitted ?? 64 * MiB;
    const codeCommitted = opts.codeCacheCommitted ?? 240 * MiB;
    const codeUsed = opts.codeCacheUsed ?? 0;
    const ccsUsed = opts.ccsUsed ?? 0;
    const ccsMax = opts.ccsMax === undefined ? 1024 * MiB : opts.ccsMax;
    const gcNames = { young: 'G1 Young Generation', old: 'G1 Old Generation', concurrent: 'G1 Concurrent GC', ...(opts.gcNames ?? {}) };
    const heapPools = [
      pool('G1 Eden Space', edenUsed, 512 * MiB, null),
      pool('G1 Survivor Space', survivorUsed, survivorCommitted, null),
      pool('G1 Old Gen', oldUsed, opts.oldMax ?? 1024 * MiB, opts.oldMax ?? 1024 * MiB)
    ];
    const nonheapPools = [
      pool('Metaspace', metaUsed, 128 * MiB, opts.metaMax ?? null),
      pool('Compressed Class Space', ccsUsed, 64 * MiB, ccsMax),
      pool("CodeHeap 'non-nmethods'", codeUsed / 3, codeCommitted / 3, null),
      pool("CodeHeap 'profiled nmethods'", codeUsed / 3, codeCommitted / 3, null),
      pool("CodeHeap 'non-profiled nmethods'", codeUsed / 3, codeCommitted / 3, null)
    ];
    const threadStart = opts.threadStart ?? 42;
    const threadEnd = opts.threadEnd ?? threadStart;
    const threadCount = Math.round(threadStart + ((threadEnd - threadStart) * i) / Math.max(1, opts.count - 1));
    const runnableCount = Math.max(0, Math.round(threadCount * 0.28));
    out.push({
      id: i + 1,
      receivedAt: t,
      heapUsed,
      heapCommitted: heapMax,
      heapMax,
      nonheapUsed: metaUsed,
      nonheapCommitted: 128 * MiB,
      nonheapMax: null,
      heapPools,
      nonheapPools,
      gc: [
        { name: gcNames.young, count: youngCount, time: youngTime },
        { name: gcNames.old, count: oldCount, time: oldTime },
        { name: gcNames.concurrent, count: Math.floor(i / 25), time: Math.floor(i / 25) }
      ],
      runtime: {
        javaHome: 'E:\\jdk\\jdk21',
        javaVersion: '21.0.12',
        osName: 'Windows 11',
        osVersion: '10.0',
        processors: 16,
        systemLoadAverage: null,
        timestamp: t,
        uptime: 120_000 + (t - start)
      },
      threads: [],
      threadStates: { RUNNABLE: runnableCount, WAITING: Math.max(0, threadCount - runnableCount), BLOCKED: 0 },
      threadCount,
      runnableCount,
      daemonCount: 20,
      gcCountTotal: youngCount + oldCount + Math.floor(i / 25),
      gcTimeTotal: youngTime + oldTime + Math.floor(i / 25)
    });
  }
  return out;
}

let failures = 0;
function check(name: string, cond: boolean, detail?: unknown) {
  if (cond) {
    console.log('  ok   ' + name);
  } else {
    failures++;
    console.log('  FAIL ' + name + (detail !== undefined ? ' -> ' + JSON.stringify(detail) : ''));
  }
}

function ids(recs: Array<{ id: string }>): string[] {
  return recs.map((r) => r.id);
}

console.log('== format helpers ==');
check('jvmSize 4g', jvmSize(4 * 1024 * MiB) === '4g', jvmSize(4 * 1024 * MiB));
check('jvmSize 1536m', jvmSize(1536 * MiB) === '1536m', jvmSize(1536 * MiB));
check('niceRoundUp 1.3GiB -> 1.5GiB', niceRoundUp(1.3 * 1024 * MiB) === 1.5 * 1024 * MiB, niceRoundUp(1.3 * 1024 * MiB));
check('formatPercent', formatPercent(0.75) === '75.0%');
check('formatMs 0.5s', formatMs(500) === '500.0 ms');
check('formatBytes 4GiB', formatBytes(4 * 1024 * MiB).includes('GiB'));
check('prettyCollectorName snake_case', prettyCollectorName('g1_young_generation') === 'G1 Young Generation', prettyCollectorName('g1_young_generation'));
check('prettyCollectorName concurrent', prettyCollectorName('g1_concurrent_gc') === 'G1 Concurrent GC', prettyCollectorName('g1_concurrent_gc'));
check('prettyCollectorName keeps display name', prettyCollectorName('G1 Old Generation') === 'G1 Old Generation');
check('uniqueCollectorNames dedupes', JSON.stringify(uniqueCollectorNames(['g1_young_generation', 'G1 Young Generation', 'g1_old_generation'])) === JSON.stringify(['G1 Young Generation', 'G1 Old Generation']));
check('prettyPoolName g1_survivor_space', prettyPoolName('g1_survivor_space') === 'G1 Survivor Space', prettyPoolName('g1_survivor_space'));
check('prettyPoolName g1_eden_space', prettyPoolName('g1_eden_space') === 'G1 Eden Space', prettyPoolName('g1_eden_space'));
check('prettyPoolName metaspace', prettyPoolName('metaspace') === 'Metaspace', prettyPoolName('metaspace'));
check('prettyPoolName keeps display name', prettyPoolName('G1 Old Gen') === 'G1 Old Gen');

console.log('== collector classification ==');
check('G1 Young -> young', classifyCollector('G1 Young Generation') === 'young');
check('G1 Old -> old', classifyCollector('G1 Old Generation') === 'old');
check('G1 Concurrent -> concurrent', classifyCollector('G1 Concurrent GC') === 'concurrent');
check('PS Scavenge -> young', classifyCollector('PS Scavenge') === 'young');
check('PS MarkSweep -> old', classifyCollector('PS MarkSweep') === 'old');
check('ParNew -> young', classifyCollector('ParNew') === 'young');
check('ConcurrentMarkSweep -> concurrent', classifyCollector('ConcurrentMarkSweep') === 'concurrent');

console.log('== scenario 1: healthy ==');
{
  const samples = makeSamples({ count: 180, heapMax: 2 * 1024 * MiB, heapStart: 500 * MiB, heapPeak: 900 * MiB, youngGcEveryN: 10, youngGcTimeMs: 5, oldUsed: () => 300 * MiB });
  const stats = analyzeWindow(samples, 0) as WindowStats;
  check('young GC count = 17', stats.youngCount === 17, stats.youngCount);
  check('young freq ~ 5.7/min', stats.youngFreqPerMin > 5 && stats.youngFreqPerMin < 6.5, stats.youngFreqPerMin);
  check('young avg pause = 5ms', stats.youngAvgMs === 5, stats.youngAvgMs);
  check('no old gc', stats.oldCount === 0);
  check('heap peak ratio < 0.5', (stats.heapPeakRatio ?? 1) < 0.5, stats.heapPeakRatio);
  const recs = buildRecommendations(stats, {});
  check('has healthy ok card', recs.some((r) => r.id === 'healthy' && r.severity === 'ok'), ids(recs));
  check('no warn/critical', !recs.some((r) => r.severity === 'warn' || r.severity === 'critical'), ids(recs));
  check('has gc-logging info', recs.some((r) => r.id === 'gc-logging'), ids(recs));
  const lastRec = recs[recs.length - 1];
  check('ok card sorted last', lastRec.id === 'healthy', ids(recs));
  const collectorRec = recs.find((r) => r.id === 'gc-collector-choice');
  check('G1 collector choice card present (no change flags)', !!collectorRec && collectorRec.flags.length === 0, collectorRec?.flags);
  check('oom-dump suggestion present when not enabled', recs.some((r) => r.id === 'oom-dump'), ids(recs));

  const rate = buildGcRateSeries(samples);
  const lastRate = rate.youngPerMin[rate.youngPerMin.length - 1];
  check('rolling young rate sane (3..8)', lastRate != null && lastRate > 3 && lastRate < 8, lastRate);
  const markers = buildGcMarkers(samples);
  check('GC markers detected for chart', markers.length === 17 && markers[0].index === 10 && markers[0].count === 1, { len: markers.length, first: markers[0] });
}

console.log('== scenario 2: heap pressure + frequent young GC + high pause ==');
{
  const samples = makeSamples({ count: 240, stepMs: 500, heapMax: 1024 * MiB, heapStart: 850 * MiB, heapPeak: 1020 * MiB, youngGcEveryN: 2, youngGcTimeMs: 80, oldUsed: () => 420 * MiB, oldMax: 512 * MiB });
  const stats = analyzeWindow(samples, 0) as WindowStats;
  check('young freq >= 30/min', stats.youngFreqPerMin >= 30, stats.youngFreqPerMin);
  check('young avg pause = 80ms', stats.youngAvgMs === 80, stats.youngAvgMs);
  check('peak ratio >= 0.9', (stats.heapPeakRatio ?? 0) >= 0.9, stats.heapPeakRatio);
  const recs = buildRecommendations(stats, {});
  check('heap-pressure critical', recs.some((r) => r.id === 'heap-pressure' && r.severity === 'critical'), ids(recs));
  check('young-gc-frequent warn', recs.some((r) => r.id === 'young-gc-frequent' && r.severity === 'warn'), ids(recs));
  check('young-pause-high present', recs.some((r) => r.id === 'young-pause-high'), ids(recs));
  const heapRec = recs.find((r) => r.id === 'heap-pressure');
  check('heap flags include -Xmx and -Xms', !!heapRec && heapRec.flags.some((f) => f.startsWith('-Xmx')) && heapRec.flags.some((f) => f.startsWith('-Xms')), heapRec?.flags);
  const frequent = recs.find((r) => r.id === 'young-gc-frequent');
  check('g1 suggests G1NewSizePercent', !!frequent && frequent.flags.some((f) => f.includes('G1NewSizePercent')), frequent?.flags);
}

console.log('== scenario 3: old/full GC ==');
{
  const samples = makeSamples({ count: 180, heapMax: 1024 * MiB, heapStart: 600 * MiB, heapPeak: 950 * MiB, youngGcEveryN: 10, youngGcTimeMs: 5, oldGcEveryN: 60, oldGcTimeMs: 600, oldUsed: () => 500 * MiB, oldMax: 512 * MiB });
  const stats = analyzeWindow(samples, 0) as WindowStats;
  check('old count = 2', stats.oldCount === 2, stats.oldCount);
  check('old avg = 600ms', stats.oldAvgMs === 600, stats.oldAvgMs);
  const recs = buildRecommendations(stats, {});
  const oldRec = recs.find((r) => r.id === 'old-gc');
  check('old-gc present', !!oldRec, ids(recs));
  check('old-gc critical', oldRec?.severity === 'critical', oldRec?.severity);
  check('old-gc suggests xmx + IHOP', !!oldRec && oldRec.flags.includes('-XX:InitiatingHeapOccupancyPercent=35') && oldRec.flags.some((f) => f.startsWith('-Xmx')), oldRec?.flags);
}

console.log('== scenario 4: old gen growth without old GC ==');
{
  const samples = makeSamples({ count: 300, heapMax: 2 * 1024 * MiB, heapStart: 500 * MiB, heapPeak: 700 * MiB, youngGcEveryN: 12, youngGcTimeMs: 4, oldUsed: (i) => (200 + (i / 299) * 200) * MiB, edenUsed: () => 100 * MiB });
  const stats = analyzeWindow(samples, 0) as WindowStats;
  check('old gen growth > 20 MiB/min', stats.oldGenGrowthMBPerMin > 20, stats.oldGenGrowthMBPerMin);
  const recs = buildRecommendations(stats, {});
  check('old-gen-growth warn', recs.some((r) => r.id === 'old-gen-growth' && r.severity === 'warn'), ids(recs));
}

console.log('== scenario 5: metaspace growth ==');
{
  const samples = makeSamples({ count: 300, heapMax: 2 * 1024 * MiB, heapStart: 500 * MiB, heapPeak: 700 * MiB, youngGcEveryN: 12, youngGcTimeMs: 4, metaUsed: (i) => (100 + (i / 299) * 60) * MiB });
  const stats = analyzeWindow(samples, 0) as WindowStats;
  check('metaspace growth ~ 12 MiB/min', stats.metaspaceGrowthMBPerMin > 8 && stats.metaspaceGrowthMBPerMin < 16, stats.metaspaceGrowthMBPerMin);
  const recs = buildRecommendations(stats, {});
  check('metaspace warn', recs.some((r) => r.id === 'metaspace' && r.severity === 'warn'), ids(recs));
}

console.log('== scenario 6: jvm args parsing & -Xms/-Xmx advice ==');
{
  check('parseSizeFlag 4g', parseSizeFlag('4g') === 4 * 1024 * MiB);
  check('parseSizeFlag 512m', parseSizeFlag('512m') === 512 * MiB);
  check('parseSizeFlag 2048k', parseSizeFlag('2048k') === 2 * MiB);
  check('parseSizeFlag bad', parseSizeFlag('abc') === null);
  const parsed = parseJvmArgs(['-Xmx4g', '-Xms512m', '-XX:MaxGCPauseMillis=100', '-XX:+UseG1GC', '-Xlog:gc*:file=gc.log']);
  check('parsed xmx', parsed.xmx === 4 * 1024 * MiB);
  check('parsed xms', parsed.xms === 512 * MiB);
  check('parsed gc G1', parsed.gc === 'G1');
  check('parsed pause target', parsed.maxGcPauseMillis === 100);
  check('parsed gc logging', parsed.hasGcLogging === true);

  const samples = makeSamples({ count: 180, heapMax: 2 * 1024 * MiB, heapStart: 500 * MiB, heapPeak: 900 * MiB, youngGcEveryN: 10, youngGcTimeMs: 5 });
  const stats = analyzeWindow(samples, 0) as WindowStats;
  const jvmInfo: JvmInfo = { fetchedAt: Date.now(), inputArguments: ['-Xmx4g', '-Xms512m', '-XX:+UseG1GC', '-Xlog:gc*:file=gc.log'], collectors: ['G1 Young Generation'], heapMax: 4 * 1024 * MiB, heapUsed: 0, nonheapMax: null, javaVersion: '21.0.12' };
  const recs = buildRecommendations(stats, { jvmInfo });
  const rec = recs.find((r) => r.id === 'xms-xmx');
  check('xms-xmx info present', !!rec && rec.severity === 'info', ids(recs));
  check('xms-xmx flags', !!rec && rec.flags.includes('-Xms4g') && rec.flags.includes('-Xmx4g'), rec?.flags);
  check('gc-logging skipped when logging on', !recs.some((r) => r.id === 'gc-logging'), ids(recs));
}

console.log('== scenario 7: digest size & report ==');
{
  const samples = makeSamples({ count: 300, heapMax: 2 * 1024 * MiB, youngGcEveryN: 10, youngGcTimeMs: 5, oldGcEveryN: 90, oldGcTimeMs: 300 });
  const stats5m = analyzeWindow(samples, 300_000) as WindowStats;
  const recs = buildRecommendations(stats5m, {});
  const digest = buildDigestMarkdown({
    samples,
    jvmInfo: { fetchedAt: Date.now(), inputArguments: ['-Xmx2g', '-XX:+UseG1GC'], collectors: ['G1 Young Generation', 'G1 Old Generation', 'G1 Concurrent GC'], heapMax: 2 * 1024 * MiB, heapUsed: 0, nonheapMax: null, javaVersion: '21.0.12', options: { MaxGCPauseMillis: '200', G1NewSizePercent: '5', HeapDumpOnOutOfMemoryError: 'false' } },
    recommendations: recs,
    target: { pid: 1234, name: 'demo-app.jar', baseUrl: 'http://127.0.0.1:8563' }
  });
  const bytes = new Blob([digest]).size;
  console.log('  digest bytes = ' + bytes);
  check('digest has all sections', ['## 1.', '## 2.', '## 3.', '## 4.', '## 5.'].every((h) => digest.includes(h)));
  check('digest compact (< 12 KB)', bytes < 12 * 1024, bytes);
  check('digest mentions heap peak limit', digest.includes('堆峰值/上限'));
  check('digest includes per-minute rows', digest.includes('| 分钟 |'));
  check('digest includes vmoption excerpt', digest.includes('vmoption 摘录') && digest.includes('MaxGCPauseMillis=200') && digest.includes('HeapDumpOnOutOfMemoryError=false'), digest.match(/vmoption 摘录[^\n]*/)?.[0]);
  check('digest includes collector pairing line', digest.includes('收集器组合：新生代'));
  const report = buildReportMarkdown({ samples, jvmInfo: null, recommendations: recs, target: { pid: 1, name: 'x', baseUrl: 'http://127.0.0.1:8563' } }, '{"summary":"ok","findings":[]}', 'test-model');
  check('report embeds AI section', report.includes('## 6. AI 分析结果') && report.includes('test-model'));
}

console.log('== scenario 8: AI advice parsing & config ==');
{
  const fenced = '```json\n{"summary":"总体健康","findings":[{"severity":"warn","title":"年轻代 GC 偏频","evidence":"6 次/分","suggestion":"增大新生代","flags":["-XX:G1NewSizePercent=20"],"confidence":"medium"}],"nextSteps":["继续观察 30 分钟"]}\n```';
  const adv = parseAiAdvice(fenced);
  check('parsed fenced advice', !!adv && adv.findings.length === 1 && adv.findings[0].severity === 'warn' && adv.findings[0].flags[0] === '-XX:G1NewSizePercent=20', adv);
  check('parsed summary', adv?.summary === '总体健康');
  check('parsed nextSteps', adv?.nextSteps.length === 1);
  check('invalid content -> null', parseAiAdvice('not json at all') === null);
  check('missing findings -> null', parseAiAdvice('{"summary":"x"}') === null);
  check('isAiConfigured true', isAiConfigured({ baseUrl: 'https://api.example.com/v1', apiKey: '', model: 'm' }));
  check('isAiConfigured false when empty model', !isAiConfigured({ baseUrl: 'https://api.example.com/v1', apiKey: 'k', model: ' ' }));
  check('user prompt wraps digest', buildAiUserPrompt('# digest').includes('# digest'));
  const withExtra = buildAiUserPrompt('# digest', '不改动堆大小；不要更换 GC 收集器类型');
  check('user prompt includes extra constraints heading', withExtra.includes('## 用户附加约束（必须严格遵守）'));
  check('user prompt includes extra constraints text', withExtra.includes('不改动堆大小') && withExtra.includes('不要更换 GC 收集器类型'));
  check('user prompt without extra has no constraints heading', !buildAiUserPrompt('# digest').includes('用户附加约束'));
}

console.log('== scenario 9: G1 pause target too tight ==');
{
  const samples = makeSamples({ count: 240, stepMs: 500, heapMax: 1024 * MiB, heapStart: 500 * MiB, heapPeak: 700 * MiB, youngGcEveryN: 2, youngGcTimeMs: 1, oldUsed: () => 200 * MiB });
  const stats = analyzeWindow(samples, 0) as WindowStats;
  const jvmInfo: JvmInfo = { fetchedAt: Date.now(), inputArguments: ['-Xmx1g', '-XX:+UseG1GC', '-XX:MaxGCPauseMillis=50'], collectors: ['G1 Young Generation', 'G1 Old Generation', 'G1 Concurrent GC'], heapMax: 1024 * MiB, heapUsed: 0, nonheapMax: null, javaVersion: '21.0.12', options: { MaxGCPauseMillis: '50', InitialHeapSize: String(1024 * MiB), MaxHeapSize: String(1024 * MiB) } };
  const recs = buildRecommendations(stats, { jvmInfo });
  const tight = recs.find((r) => r.id === 'gc-pause-target-tight');
  check('gc-pause-target-tight present', !!tight, ids(recs));
  check('tight target suggests raising MaxGCPauseMillis to 200', !!tight && tight.flags.includes('-XX:MaxGCPauseMillis=200'), tight?.flags);
  check('young-gc-frequent uses G1NewSizePercent flags', recs.some((r) => r.id === 'young-gc-frequent' && r.flags.includes('-XX:G1NewSizePercent=20')), recs.find((r) => r.id === 'young-gc-frequent')?.flags);
}

console.log('== scenario 10: Parallel collector + NewRatio imbalance ==');
{
  const samples = makeSamples({ count: 180, heapMax: 2 * 1024 * MiB, heapStart: 600 * MiB, heapPeak: 900 * MiB, youngGcEveryN: 5, youngGcTimeMs: 60, oldUsed: () => 400 * MiB, oldMax: 1024 * MiB, gcNames: { young: 'PS Scavenge', old: 'PS MarkSweep', concurrent: 'Other Concurrent GC' } });
  const stats = analyzeWindow(samples, 0) as WindowStats;
  const jvmInfo: JvmInfo = { fetchedAt: Date.now(), inputArguments: ['-Xmx2g', '-Xms2g', '-XX:+UseParallelGC', '-XX:NewRatio=6'], collectors: ['PS Scavenge', 'PS MarkSweep'], heapMax: 2 * 1024 * MiB, heapUsed: 0, nonheapMax: null, javaVersion: '21.0.12', options: { NewRatio: '6', MaxGCPauseMillis: '200' } };
  const recs = buildRecommendations(stats, { jvmInfo });
  const ratio = recs.find((r) => r.id === 'young-old-ratio');
  check('young-old-ratio present for NewRatio=6', !!ratio && ratio.flags.includes('-XX:NewRatio=2'), ratio?.flags);
  const collector = recs.find((r) => r.id === 'gc-collector-choice');
  check('Parallel collector advice mentions young/old pair', !!collector && collector.finding.includes('PS Scavenge') && collector.finding.includes('PS MarkSweep'), collector?.finding);
  check('Parallel pause issue suggests G1', !!collector && collector.flags.includes('-XX:+UseG1GC'), collector?.flags);
}

console.log('== scenario 11: Survivor / CCS / CodeCache / OOM protection ==');
{
  const samples = makeSamples({ count: 120, heapMax: 2 * 1024 * MiB, heapStart: 500 * MiB, heapPeak: 700 * MiB, youngGcEveryN: 10, youngGcTimeMs: 3, oldUsed: (i) => (100 + (i / 119) * 60) * MiB, edenUsed: () => 80 * MiB, survivorUsed: 60 * MiB, survivorCommitted: 64 * MiB, ccsUsed: 900 * MiB, ccsMax: 1024 * MiB, codeCacheUsed: 220 * MiB, codeCacheCommitted: 240 * MiB });
  const stats = analyzeWindow(samples, 0) as WindowStats;
  const jvmInfo: JvmInfo = { fetchedAt: Date.now(), inputArguments: ['-Xmx2g', '-Xms2g', '-XX:+UseG1GC'], collectors: ['G1 Young Generation'], heapMax: 2 * 1024 * MiB, heapUsed: 0, nonheapMax: null, javaVersion: '21.0.12', options: { HeapDumpOnOutOfMemoryError: 'false', G1NewSizePercent: '5' } };
  const recs = buildRecommendations(stats, { jvmInfo });
  check('survivor-pressure present', recs.some((r) => r.id === 'survivor-pressure' && r.flags.includes('-XX:TargetSurvivorRatio=90')), ids(recs));
  check('compressed-class-space present', recs.some((r) => r.id === 'compressed-class-space' && r.flags.some((x) => x.startsWith('-XX:CompressedClassSpaceSize='))), recs.find((r) => r.id === 'compressed-class-space')?.flags);
  check('codecache present', recs.some((r) => r.id === 'codecache' && r.flags.some((x) => x.startsWith('-XX:ReservedCodeCacheSize='))), recs.find((r) => r.id === 'codecache')?.flags);
  check('oom-dump present when option false', recs.some((r) => r.id === 'oom-dump'), ids(recs));
}

console.log('== scenario 12: OOM protection already enabled, heap over-provisioned, thread growth ==');
{
  const samples = makeSamples({ count: 200, heapMax: 4 * 1024 * MiB, heapStart: 200 * MiB, heapPeak: 400 * MiB, youngGcEveryN: 25, youngGcTimeMs: 3, oldUsed: (i) => (100 + (i / 199) * 5) * MiB });
  const stats = analyzeWindow(samples, 0) as WindowStats;
  const jvmInfo: JvmInfo = { fetchedAt: Date.now(), inputArguments: ['-Xmx4g', '-Xms4g', '-XX:+UseG1GC', '-XX:+HeapDumpOnOutOfMemoryError'], collectors: ['G1 Young Generation'], heapMax: 4 * 1024 * MiB, heapUsed: 0, nonheapMax: null, javaVersion: '21.0.12', options: { HeapDumpOnOutOfMemoryError: 'true' } };
  const recs = buildRecommendations(stats, { jvmInfo });
  check('oom-dump skipped when already enabled', !recs.some((r) => r.id === 'oom-dump'), ids(recs));
  check('heap-overprovisioned info when peak < 30% for 3min+', recs.some((r) => r.id === 'heap-overprovisioned'), ids(recs));
  const growthSamples = makeSamples({ count: 120, heapMax: 2 * 1024 * MiB, heapStart: 500 * MiB, heapPeak: 900 * MiB, youngGcEveryN: 10, youngGcTimeMs: 5, threadStart: 40, threadEnd: 80 });
  const growthStats = analyzeWindow(growthSamples, 0) as WindowStats;
  const growthRecs = buildRecommendations(growthStats, {});
  check('thread-growth present when threads grow ~20/min', growthRecs.some((r) => r.id === 'thread-growth'), ids(growthRecs));
}

console.log('== scenario 13: AI delta digest & context prompt ==');
{
  const samples = makeSamples({ count: 300, heapMax: 2 * 1024 * MiB, youngGcEveryN: 10, youngGcTimeMs: 5, oldGcEveryN: 90, oldGcTimeMs: 300 });
  const jvmInfo: JvmInfo = { fetchedAt: Date.now(), inputArguments: ['-Xmx2g', '-XX:+UseG1GC'], collectors: ['G1 Young Generation', 'G1 Old Generation', 'G1 Concurrent GC'], heapMax: 2 * 1024 * MiB, heapUsed: 0, nonheapMax: null, javaVersion: '21.0.12', options: { MaxGCPauseMillis: '200' } };
  const target = { pid: 1234, name: 'demo-app.jar', baseUrl: 'http://127.0.0.1:8563' };
  const recs = buildRecommendations(analyzeWindow(samples, 60_000) as WindowStats, { jvmInfo });
  const full = buildDigestMarkdown({ samples, jvmInfo, recommendations: recs, target });
  const delta = buildDeltaDigestMarkdown({ samples, jvmInfo, recommendations: recs, target, sinceAt: samples[280].receivedAt });
  check('delta digest has delta title', delta.includes('# JVM 调优增量分析包'));
  check('delta digest counts only newer samples', delta.includes('新增样本：19 个'), delta.split('\n').slice(0, 6).join(' | '));
  check('delta digest has current snapshot', delta.includes('## 1. 当前快照'));
  check('delta digest has change window', delta.includes('## 2. 变化窗口（自上次分析以来）'));
  check('delta digest is smaller than full digest', delta.length < full.length, 'delta=' + delta.length + ' full=' + full.length);
  const prompt = buildAiDeltaUserPrompt(delta, '不改动堆大小（-Xms/-Xmx）');
  check('delta prompt includes delta digest', prompt.includes('# JVM 调优增量分析包'));
  check('delta prompt includes constraints', prompt.includes('## 用户附加约束（必须严格遵守）') && prompt.includes('不改动堆大小'));
}

console.log('== scenario 14: long-running trend archive, compression & AI prompt caps ==');
{
  const archive = new TrendArchive();
  const longSamples = makeSamples({
    count: 9 * 24 * 60,
    stepMs: 60_000,
    heapMax: 2 * 1024 * MiB,
    heapStart: 500 * MiB,
    heapPeak: 900 * MiB,
    youngGcEveryN: 10,
    youngGcTimeMs: 5,
    oldGcEveryN: 90,
    oldGcTimeMs: 300,
    oldUsed: (i) => (300 + i * 0.02) * MiB
  });
  for (const s of longSamples) archive.addSample(s);
  const snap = archive.snapshot();
  check('minute archive capped at 24h', snap.minutes.length === MAX_TREND_MINUTES, snap.minutes.length);
  check('hour archive capped at 7d', snap.hours.length === MAX_TREND_HOURS, snap.hours.length);

  const recent = longSamples.slice(-1800);
  const jvmInfo: JvmInfo = { fetchedAt: Date.now(), inputArguments: ['-Xmx2g', '-XX:+UseG1GC'], collectors: ['G1 Young Generation', 'G1 Old Generation', 'G1 Concurrent GC'], heapMax: 2 * 1024 * MiB, heapUsed: 0, nonheapMax: null, javaVersion: '21.0.12', options: { MaxGCPauseMillis: '200' } };
  const target = { pid: 4321, name: 'long-running.jar', baseUrl: 'http://127.0.0.1:8563' };
  const recs = buildRecommendations(analyzeWindow(recent, 60_000) as WindowStats, { jvmInfo });
  const full = buildDigestMarkdown({ samples: recent, jvmInfo, recommendations: recs, target, trend: snap });
  const delta = buildDeltaDigestMarkdown({ samples: recent, jvmInfo, recommendations: recs, target, sinceAt: recent[recent.length - 300].receivedAt, trend: snap });
  check('full digest has long-term trend section', full.includes('## 长期趋势摘要（多分辨率压缩）') && full.includes('### 关键趋势特征'));
  check('full digest has 7-day horizon features', full.includes('近 7 天') && full.includes('MiB/min (R²'));
  check('full digest uses hourly compression for >24h span', full.includes('小时聚合，最多 16 行'));
  const trendTableRows = (full.split('### 趋势压缩采样')[1] || '').split('\n').filter((l) => l.startsWith('| ') && !l.startsWith('| 区间') && !l.startsWith('| ---')).length;
  check('compressed table capped at 16 rows', trendTableRows > 0 && trendTableRows <= 16, trendTableRows);
  check('full digest under hard cap without truncation', full.length <= MAX_DIGEST_CHARS && !full.includes('按 AI 长度上限截断'), 'chars=' + full.length);
  check('delta digest has compact trend features only', delta.includes('## 长期趋势摘要（多分辨率压缩）') && delta.includes('### 关键趋势特征') && !delta.includes('### 趋势压缩采样'));
  check('delta digest under hard cap', delta.length <= MAX_DELTA_DIGEST_CHARS, 'chars=' + delta.length);

  const shortSamples = makeSamples({ count: 300, heapMax: 2 * 1024 * MiB, youngGcEveryN: 10, youngGcTimeMs: 5 });
  const shortArchive = new TrendArchive();
  for (const s of shortSamples) shortArchive.addSample(s);
  const shortDigest = buildDigestMarkdown({ samples: shortSamples, jvmInfo, recommendations: recs, target, trend: shortArchive.snapshot() });
  check('short session omits long-term trend section', !shortDigest.includes('长期趋势摘要'));
}

console.log(failures === 0 ? '\nALL LOGIC TESTS PASSED' : '\n' + failures + ' LOGIC TEST(S) FAILED');
if (failures > 0) process.exit(1);
