const MIB = 1024 * 1024;
const GIB = 1024 * MIB;

export function formatBytes(bytes: number | null | undefined): string {
  if (bytes == null || !Number.isFinite(bytes)) return '—';
  const abs = Math.abs(bytes);
  if (abs >= GIB) return (bytes / GIB).toFixed(2) + ' GiB';
  if (abs >= MIB) return (bytes / MIB).toFixed(1) + ' MiB';
  if (abs >= 1024) return (bytes / 1024).toFixed(1) + ' KiB';
  return Math.round(bytes) + ' B';
}

export function formatMiB(bytes: number | null | undefined, digits = 1): string {
  if (bytes == null || !Number.isFinite(bytes)) return '—';
  return (bytes / MIB).toFixed(digits) + ' MiB';
}

export function formatPercent(ratio: number | null | undefined, digits = 1): string {
  if (ratio == null || !Number.isFinite(ratio)) return '—';
  return (ratio * 100).toFixed(digits) + '%';
}

export function formatMs(ms: number | null | undefined, digits = 1): string {
  if (ms == null || !Number.isFinite(ms)) return '—';
  if (ms >= 1000) return (ms / 1000).toFixed(2) + ' s';
  return ms.toFixed(digits) + ' ms';
}

export function formatNum(value: number | null | undefined, digits = 1): string {
  if (value == null || !Number.isFinite(value)) return '—';
  return value.toFixed(digits);
}

export function formatDuration(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return '—';
  const totalSeconds = Math.floor(ms / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) return hours + ' 小时 ' + minutes + ' 分';
  if (minutes > 0) return minutes + ' 分 ' + seconds + ' 秒';
  return seconds + ' 秒';
}

export function formatClock(timestampMs: number): string {
  const d = new Date(timestampMs);
  const pad = (n: number) => String(n).padStart(2, '0');
  return pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds());
}

export function formatDateTime(timestampMs: number): string {
  const d = new Date(timestampMs);
  const pad = (n: number) => String(n).padStart(2, '0');
  return d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()) + '-' + pad(d.getHours()) + pad(d.getMinutes()) + pad(d.getSeconds());
}

/** Round up to a human-friendly JVM heap size step (64 MiB .. 512 MiB). */
export function niceRoundUp(bytes: number): number {
  if (!Number.isFinite(bytes) || bytes <= 0) return 256 * MIB;
  const step = bytes >= 4 * GIB ? 512 * MIB : bytes >= 1 * GIB ? 256 * MIB : bytes >= 512 * MIB ? 128 * MIB : 64 * MIB;
  return Math.ceil(bytes / step) * step;
}

/** Render a heap size for a -Xmx/-Xms flag, e.g. 4g or 1536m. */
export function jvmSize(bytes: number): string {
  const mib = Math.max(64, Math.ceil(bytes / MIB));
  if (mib % 1024 === 0) return mib / 1024 + 'g';
  return mib + 'm';
}

export function shortProcessName(name: string, max = 34): string {
  if (name.length <= max) return name;
  return name.slice(0, max - 1) + '…';
}

/** Turn dashboard collector ids like `g1_young_generation` into `G1 Young Generation`. */
export function prettyCollectorName(name: string): string {
  const trimmed = name.trim();
  if (trimmed.includes('_') && trimmed === trimmed.toLowerCase()) {
    return trimmed
      .split('_')
      .filter(Boolean)
      .map((part) => {
        if (part === 'gc') return 'GC';
        if (part === 'g1' || part === 'ps' || part === 'cms' || part === 'zgc' || part === 'g1gc') return part.toUpperCase();
        return part.charAt(0).toUpperCase() + part.slice(1);
      })
      .join(' ');
  }
  return trimmed;
}

/** Turn dashboard pool ids like `g1_survivor_space` into `G1 Survivor Space`. */
export function prettyPoolName(name: string): string {
  const trimmed = name.trim();
  if (trimmed === '') return trimmed;
  if (!trimmed.includes('_') || trimmed !== trimmed.toLowerCase()) {
    return trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
  }
  return trimmed
    .split('_')
    .filter(Boolean)
    .map((part) => {
      if (part === 'g1' || part === 'ps' || part === 'zgc' || part === 'g1gc') return part.toUpperCase();
      if (part === 'gc') return 'GC';
      return part.charAt(0).toUpperCase() + part.slice(1);
    })
    .join(' ');
}

export function uniqueCollectorNames(names: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of names) {
    const pretty = prettyCollectorName(raw);
    if (!pretty) continue;
    const key = pretty.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(pretty);
  }
  return out;
}
