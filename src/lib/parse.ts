import type { ArthasEvent } from './arthas';

export interface MemoryPool {
  name: string;
  used: number;
  total: number;
  max: number | null;
}

export interface GcStat {
  name: string;
  count: number;
  time: number;
}

export interface RuntimeInfo {
  javaHome: string | null;
  javaVersion: string | null;
  osName: string | null;
  osVersion: string | null;
  processors: number | null;
  systemLoadAverage: number | null;
  timestamp: number | null;
  uptime: number | null;
}

export interface ThreadInfo {
  id: number | null;
  name: string;
  state: string;
  cpu: number;
  daemon: boolean;
}

export interface DashboardSample {
  id: number;
  receivedAt: number;
  heapUsed: number;
  heapCommitted: number;
  heapMax: number | null;
  nonheapUsed: number;
  nonheapCommitted: number;
  nonheapMax: number | null;
  heapPools: MemoryPool[];
  nonheapPools: MemoryPool[];
  gc: GcStat[];
  runtime: RuntimeInfo;
  threads: ThreadInfo[];
  threadStates: Record<string, number>;
  threadCount: number;
  runnableCount: number;
  daemonCount: number;
  gcCountTotal: number;
  gcTimeTotal: number;
}

function num(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function str(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function toPool(raw: unknown): MemoryPool | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const name = str(r.name);
  if (!name) return null;
  const maxRaw = num(r.max);
  return {
    name,
    used: num(r.used) ?? 0,
    total: num(r.total) ?? 0,
    max: maxRaw != null && maxRaw > 0 ? maxRaw : null
  };
}

function toThread(raw: unknown): ThreadInfo | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  return {
    id: num(r.id),
    name: str(r.name) || '(unnamed)',
    state: str(r.state) || 'UNKNOWN',
    cpu: num(r.cpu) ?? 0,
    daemon: Boolean(r.daemon)
  };
}

export function parseDashboardEvent(event: ArthasEvent, receivedAt: number, id: number): DashboardSample | null {
  if (!event || event.type !== 'dashboard') return null;
  const memoryInfo = event.memoryInfo as Record<string, unknown> | undefined;
  if (!memoryInfo) return null;
  const heapRaw = Array.isArray(memoryInfo.heap) ? memoryInfo.heap : [];
  const nonheapRaw = Array.isArray(memoryInfo.nonheap) ? memoryInfo.nonheap : [];
  const heapAll = heapRaw.map(toPool).filter((p): p is MemoryPool => Boolean(p));
  const nonheapAll = nonheapRaw.map(toPool).filter((p): p is MemoryPool => Boolean(p));
  const heapSummary = heapAll.find((p) => p.name === 'heap') ?? heapAll[0] ?? null;
  const nonheapSummary = nonheapAll.find((p) => p.name === 'nonheap') ?? nonheapAll[0] ?? null;
  const heapPools = heapAll.filter((p) => p !== heapSummary && p.name !== 'heap');
  const nonheapPools = nonheapAll.filter((p) => p !== nonheapSummary && p.name !== 'nonheap');

  const gcRaw = Array.isArray(event.gcInfos) ? (event.gcInfos as unknown[]) : [];
  const gc: GcStat[] = gcRaw
    .map((raw) => {
      if (!raw || typeof raw !== 'object') return null;
      const r = raw as Record<string, unknown>;
      const name = str(r.name);
      if (!name) return null;
      return {
        name,
        count: num(r.collectionCount) ?? 0,
        time: num(r.collectionTime) ?? 0
      };
    })
    .filter((g): g is GcStat => Boolean(g));

  const runtimeRaw = (event.runtimeInfo ?? {}) as Record<string, unknown>;
  const runtime: RuntimeInfo = {
    javaHome: str(runtimeRaw.javaHome),
    javaVersion: str(runtimeRaw.javaVersion),
    osName: str(runtimeRaw.osName),
    osVersion: str(runtimeRaw.osVersion),
    processors: num(runtimeRaw.processors),
    systemLoadAverage: num(runtimeRaw.systemLoadAverage),
    timestamp: num(runtimeRaw.timestamp),
    uptime: num(runtimeRaw.uptime)
  };

  const threadsRaw = Array.isArray(event.threads) ? event.threads : [];
  const threads = threadsRaw.map(toThread).filter((t): t is ThreadInfo => Boolean(t));
  const threadStates: Record<string, number> = {};
  for (const t of threads) {
    threadStates[t.state] = (threadStates[t.state] ?? 0) + 1;
  }

  const heapUsed = heapSummary ? heapSummary.used : heapPools.reduce((sum, p) => sum + p.used, 0);
  const heapCommitted = heapSummary ? heapSummary.total : heapPools.reduce((sum, p) => sum + p.total, 0);
  const heapMax = heapSummary ? heapSummary.max : null;
  const nonheapUsed = nonheapSummary ? nonheapSummary.used : nonheapPools.reduce((sum, p) => sum + p.used, 0);
  const nonheapCommitted = nonheapSummary ? nonheapSummary.total : nonheapPools.reduce((sum, p) => sum + p.total, 0);
  const nonheapMax = nonheapSummary ? nonheapSummary.max : null;

  return {
    id,
    receivedAt,
    heapUsed,
    heapCommitted,
    heapMax,
    nonheapUsed,
    nonheapCommitted,
    nonheapMax,
    heapPools,
    nonheapPools,
    gc,
    runtime,
    threads,
    threadStates,
    threadCount: threads.length,
    runnableCount: threadStates.RUNNABLE ?? 0,
    daemonCount: threads.filter((t) => t.daemon).length,
    gcCountTotal: gc.reduce((sum, g) => sum + g.count, 0),
    gcTimeTotal: gc.reduce((sum, g) => sum + g.time, 0)
  };
}

export interface JvmInfo {
  fetchedAt: number;
  inputArguments: string[];
  collectors: string[];
  heapMax: number | null;
  heapUsed: number | null;
  nonheapMax: number | null;
  javaVersion: string | null;
  /** Effective VM options from the Arthas `vmoption` command, keyed by option name. */
  options: Record<string, string>;
}

export interface VmOptionInfo {
  name: string;
  value: string;
  origin: string;
  writeable: boolean;
}

/** Parse the Arthas `vmoption` command results (supports both the structured array and table text). */
export function parseVmOptions(results: unknown[]): VmOptionInfo[] {
  const list: VmOptionInfo[] = [];
  for (const raw of results as Array<Record<string, unknown>>) {
    if (!raw || raw.type !== 'vmoption') continue;
    const options = raw.vmOptions;
    if (Array.isArray(options)) {
      for (const item of options as Array<Record<string, unknown>>) {
        if (!item) continue;
        const name = typeof item.name === 'string' ? item.name : '';
        if (!name) continue;
        list.push({
          name,
          value: item.value == null ? '' : String(item.value),
          origin: typeof item.origin === 'string' ? item.origin : '',
          writeable: Boolean(item.writeable)
        });
      }
    } else if (typeof options === 'string') {
      // Table text: "name  origin  value  writeable"
      for (const line of options.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed || /^name\s+origin/i.test(trimmed) || /^-+\s+-+/.test(trimmed)) continue;
        const m = trimmed.match(/^(\S+)\s+(\S+)\s*(.*?)\s+(true|false)$/i);
        if (!m) continue;
        list.push({ name: m[1], value: m[3].trim(), origin: m[2], writeable: m[4].toLowerCase() === 'true' });
      }
    }
  }
  return list;
}

export function vmOptionMap(list: VmOptionInfo[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const opt of list) {
    if (opt.name) out[opt.name] = opt.value;
  }
  return out;
}

/** Parse the result of the Arthas `jvm` command (results[0].jvmInfo). */
export function parseJvmInfo(results: unknown[], fetchedAt: number): JvmInfo | null {
  const result = (results as Array<Record<string, unknown>>).find((r) => r && typeof r === 'object' && r.jvmInfo);
  if (!result) return null;
  const info = (result.jvmInfo ?? {}) as Record<string, unknown>;
  const runtime = Array.isArray(info.RUNTIME) ? (info.RUNTIME as Array<Record<string, unknown>>) : [];
  const runtimeValue = (name: string) => runtime.find((r) => r && r.name === name)?.value;

  const rawArgs = runtimeValue('INPUT-ARGUMENTS');
  let inputArguments: string[] = [];
  if (Array.isArray(rawArgs)) {
    inputArguments = rawArgs.map((v) => String(v)).filter((v) => v.trim() !== '');
  } else if (typeof rawArgs === 'string') {
    inputArguments = rawArgs.split(/\s+/).filter((v) => v.trim() !== '');
  }

  const collectorsRaw = info['GARBAGE-COLLECTORS'];
  const collectors: string[] = [];
  if (Array.isArray(collectorsRaw)) {
    for (const item of collectorsRaw as unknown[]) {
      if (!item || typeof item !== 'object') continue;
      const obj = item as Record<string, unknown>;
      const value = (obj.value ?? obj) as Record<string, unknown>;
      const name = str(obj.name) || str(value.name);
      if (name) collectors.push(name);
    }
  } else if (collectorsRaw && typeof collectorsRaw === 'object') {
    for (const [key, value] of Object.entries(collectorsRaw as Record<string, unknown>)) {
      if (key === 'desc') continue;
      if (key === 'name' && typeof value === 'string') collectors.push(value);
    }
  }

  let heapMax: number | null = null;
  let heapUsed: number | null = null;
  let nonheapMax: number | null = null;
  const memory = info.MEMORY;
  if (Array.isArray(memory)) {
    for (const item of memory as unknown[]) {
      if (!item || typeof item !== 'object') continue;
      const obj = item as Record<string, unknown>;
      const value = (obj.value ?? {}) as Record<string, unknown>;
      const name = str(obj.name) || '';
      const valueName = str(value.name) || '';
      if (name === 'HEAP-MEMORY-USAGE' || valueName === 'heap') {
        const max = num(value.max);
        const used = num(value.used);
        if (max != null && max > 0) heapMax = max;
        if (used != null) heapUsed = used;
      }
      if (name === 'NO-HEAP-MEMORY-USAGE' || valueName === 'nonheap') {
        const max = num(value.max);
        if (max != null && max > 0) nonheapMax = max;
      }
    }
  }

  const javaVersion = (() => {
    const specVersion = runtimeValue('SPEC-VERSION');
    const vmVersion = runtimeValue('VM-VERSION');
    return typeof specVersion === 'string' && specVersion.trim() !== ''
      ? specVersion.trim()
      : typeof vmVersion === 'string'
        ? vmVersion.trim()
        : null;
  })();

  return { fetchedAt, inputArguments, collectors, heapMax, heapUsed, nonheapMax, javaVersion, options: {} };
}

/** Major Java version from strings like "21.0.12", "1.8.0_412" or "17". */
export function javaMajorVersion(version: string | null | undefined): number | null {
  if (!version) return null;
  const text = version.trim();
  const m = text.match(/^1\.(\d+)/);
  if (m) return Number(m[1]);
  const m2 = text.match(/^(\d+)/);
  return m2 ? Number(m2[1]) : null;
}
