import { memo, useMemo } from 'react';
import type { MemoryPool } from '../lib/parse';
import { classifyPool } from '../lib/metrics';
import { formatMiB, prettyPoolName } from '../lib/format';

function poolDisplayRank(name: string): number {
  const role = classifyPool(name);
  if (role === 'eden') return 0;
  if (role === 'survivor') return 1;
  if (role === 'old') return 2;
  return 3;
}

function survivorOrdinal(name: string): number {
  const match = name.match(/(\d+)\s*$/);
  return match ? Number(match[1]) : 0;
}

export function sortPoolsForDisplay(pools: MemoryPool[]): MemoryPool[] {
  return [...pools].sort((a, b) => {
    const rankDiff = poolDisplayRank(a.name) - poolDisplayRank(b.name);
    if (rankDiff !== 0) return rankDiff;
    if (classifyPool(a.name) === 'survivor' && classifyPool(b.name) === 'survivor') {
      return survivorOrdinal(a.name) - survivorOrdinal(b.name);
    }
    return 0;
  });
}

export const PoolsPanel = memo(function PoolsPanel({ title, pools }: { title: string; pools: MemoryPool[] }) {
  const orderedPools = useMemo(() => sortPoolsForDisplay(pools), [pools]);
  return (
    <div className="panel pools-panel">
      <h3>{title}</h3>
      {orderedPools.length === 0 ? (
        <div className="dim">当前 JVM 未返回该区域的内存池。</div>
      ) : (
        orderedPools.map((pool) => {
          const denom = pool.max ?? pool.total;
          const ratio = denom > 0 ? pool.used / denom : 0;
          return (
            <div key={pool.name} className="pool-row">
              <div className="pool-row-head">
                <span className="pool-name" title={pool.name}>{prettyPoolName(pool.name)}</span>
                <span className="pool-val mono">
                  {formatMiB(pool.used)} / {pool.max != null ? formatMiB(pool.max) : formatMiB(pool.total)}
                </span>
              </div>
              <div className="bar">
                <div className={'bar-fill' + (ratio >= 0.9 ? ' is-crit' : ratio >= 0.75 ? ' is-warn' : '')} style={{ width: Math.min(100, ratio * 100) + '%' }} />
              </div>
            </div>
          );
        })
      )}
    </div>
  );
});
