import { memo, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { formatClock } from '../lib/format';

export interface ChartSeries {
  label: string;
  color: string;
  values: Array<number | null>;
  area?: boolean;
  dashed?: boolean;
  stackId?: string;
}

export interface ChartMarker {
  index: number;
  label: string;
  detail?: string;
  count?: number;
  timeMs?: number;
}

interface TimeChartProps {
  timestamps: number[];
  series: ChartSeries[];
  markers?: ChartMarker[];
  height?: number;
  emptyText?: string;
  formatTick?: (value: number) => string;
  formatValue?: (value: number) => string;
}

const MARGIN = { top: 16, right: 18, bottom: 24, left: 54 };

function niceStep(raw: number): number {
  if (!Number.isFinite(raw) || raw <= 0) return 1;
  const exp = Math.floor(Math.log10(raw));
  const base = Math.pow(10, exp);
  const frac = raw / base;
  let nice: number;
  if (frac <= 1) nice = 1;
  else if (frac <= 2) nice = 2;
  else if (frac <= 2.5) nice = 2.5;
  else if (frac <= 5) nice = 5;
  else nice = 10;
  return nice * base;
}

interface RenderSeries extends ChartSeries {
  baseValues: Array<number | null>;
}

function TimeChart({
  timestamps,
  series,
  markers = [],
  height = 200,
  emptyText = '等待采样数据…',
  formatTick,
  formatValue
}: TimeChartProps) {
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const [width, setWidth] = useState(720);
  const [hoverIndex, setHoverIndex] = useState<number | null>(null);
  const yDomainRef = useRef<{ yMax: number; ticks: number[] } | null>(null);
  const rawId = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const uid = 'chart-' + rawId;

  useEffect(() => {
    const node = wrapRef.current;
    if (!node) return;
    const update = (next: number) => {
      if (next > 0) setWidth(Math.round(next));
    };
    update(node.clientWidth);
    if (typeof ResizeObserver === 'undefined') {
      const onResize = () => update(node.clientWidth);
      window.addEventListener('resize', onResize);
      return () => window.removeEventListener('resize', onResize);
    }
    const observer = new ResizeObserver((entries) => {
      const rect = entries[0]?.contentRect;
      if (rect) update(rect.width);
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  const count = timestamps.length;
  const renderSeries = useMemo<RenderSeries[]>(() => {
    const stackTotals = new Map<string, number[]>();
    return series.map((s) => {
      if (!s.stackId) {
        return { ...s, baseValues: Array.from({ length: count }, () => 0) };
      }
      const base = stackTotals.get(s.stackId) ?? Array.from({ length: count }, () => 0);
      const values = s.values.map((value, index) => {
        if (value == null || !Number.isFinite(value)) return null;
        const stacked = base[index] + Math.max(0, value);
        base[index] = stacked;
        return stacked;
      });
      stackTotals.set(s.stackId, base);
      return { ...s, values, baseValues: [...base].map((total, index) => total - Math.max(0, s.values[index] ?? 0)) };
    });
  }, [series, count]);

  const chart = useMemo(() => {
    if (count === 0) {
      yDomainRef.current = null;
      return { yMax: 1, ticks: [0, 1] };
    }
    let dataMax = 0;
    for (const s of renderSeries) {
      for (const v of s.values) {
        if (v != null && Number.isFinite(v) && v > dataMax) dataMax = v;
      }
    }
    const padded = dataMax <= 0 ? 1 : dataMax * 1.12;
    const step = niceStep(padded / 4);
    const candidateMax = Math.ceil(padded / step) * step;
    const candidate = {
      yMax: candidateMax,
      ticks: Array.from({ length: Math.max(1, Math.round(candidateMax / step)) + 1 }, (_, i) => i * step)
    };
    const previous = yDomainRef.current;
    // Keep the y-domain sticky so the chart does not jump while hovering between samples.
    const domain = previous && dataMax <= previous.yMax * 0.98 && dataMax >= previous.yMax * 0.6 ? previous : candidate;
    yDomainRef.current = domain;
    return domain;
  }, [renderSeries, count]);

  const geometry = useMemo(() => {
    const innerW = Math.max(40, width - MARGIN.left - MARGIN.right);
    const innerH = Math.max(40, height - MARGIN.top - MARGIN.bottom);
    const baselineY = MARGIN.top + innerH;
    const startTime = timestamps[0] ?? 0;
    const endTime = timestamps[count - 1] ?? startTime;
    const hasTimeSpan = count > 1 && endTime > startTime;
    const timeSpan = hasTimeSpan ? endTime - startTime : 1;
    const xForTimestamp = (timestamp: number) =>
      hasTimeSpan ? MARGIN.left + ((timestamp - startTime) / timeSpan) * innerW : MARGIN.left + innerW / 2;
    const xForIndex = (index: number) => xForTimestamp(timestamps[index] ?? startTime);
    const yFor = (value: number) => baselineY - (Math.max(0, Math.min(value, chart.yMax)) / chart.yMax) * innerH;
    const intervals: number[] = [];
    for (let i = 1; i < count; i++) {
      const interval = timestamps[i] - timestamps[i - 1];
      if (interval > 0) intervals.push(interval);
    }
    intervals.sort((a, b) => a - b);
    const medianInterval = intervals.length > 0 ? intervals[Math.floor(intervals.length / 2)] : 0;
    const gapThresholdMs = medianInterval > 0 ? medianInterval * 1.8 : Number.POSITIVE_INFINITY;
    const paths = renderSeries.map((s) => {
      const segments: Array<Array<{ x: number; y: number; baseY: number }>> = [];
      let current: Array<{ x: number; y: number; baseY: number }> = [];
      for (let i = 0; i < count; i++) {
        const value = s.values[i];
        const isGap = i > 0 && timestamps[i] - timestamps[i - 1] > gapThresholdMs;
        if (isGap) {
          if (current.length > 0) segments.push(current);
          current = [];
          if (value != null && Number.isFinite(value)) {
            current.push({ x: xForIndex(i), y: yFor(value), baseY: yFor(s.baseValues[i] ?? 0) });
          }
          continue;
        }
        if (value == null || !Number.isFinite(value)) {
          if (current.length > 0) segments.push(current);
          current = [];
          continue;
        }
        current.push({ x: xForIndex(i), y: yFor(value), baseY: yFor(s.baseValues[i] ?? 0) });
      }
      if (current.length > 0) segments.push(current);
      return segments.map((points) => {
        const line = points
          .map((point, index) => (index === 0 ? 'M' : 'L') + point.x.toFixed(1) + ' ' + point.y.toFixed(1))
          .join(' ');
        const area =
          s.area !== false && points.length > 1
            ? line +
              ' ' +
              points
                .slice()
                .reverse()
                .map((point) => 'L' + point.x.toFixed(1) + ' ' + point.baseY.toFixed(1))
                .join(' ') +
              ' Z'
            : null;
        return { line, area, single: points.length === 1 ? points[0] : null };
      });
    });
    return { innerW, innerH, baselineY, startTime, endTime, hasTimeSpan, timeSpan, xForIndex, yFor, paths };
  }, [timestamps, renderSeries, width, height, chart.yMax, count]);

  const { innerW, innerH, baselineY, startTime, endTime, hasTimeSpan, timeSpan, xForIndex, yFor, paths } = geometry;

  const tickText = (value: number) => {
    if (formatTick) return formatTick(value);
    return Number.isInteger(value) ? String(value) : value.toFixed(1);
  };
  const valueText = (value: number) => {
    if (formatValue) return formatValue(value);
    return Number.isInteger(value) ? String(value) : value.toFixed(1);
  };

  const handleMove = (clientX: number, target: SVGSVGElement) => {
    if (count === 0) return;
    const rect = target.getBoundingClientRect();
    const x = clientX - rect.left;
    const ratio = Math.max(0, Math.min(1, (x - MARGIN.left) / innerW));
    if (count === 1 || !hasTimeSpan) {
      setHoverIndex(Math.round(ratio * (count - 1)));
      return;
    }
    const targetTime = startTime + ratio * timeSpan;
    let low = 0;
    let high = count - 1;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (timestamps[middle] < targetTime) low = middle + 1;
      else high = middle;
    }
    const right = low;
    const left = Math.max(0, right - 1);
    setHoverIndex(Math.abs(timestamps[left] - targetTime) <= Math.abs(timestamps[right] - targetTime) ? left : right);
  };

  const handleKeyDown = (event: KeyboardEvent<SVGSVGElement>) => {
    if (count === 0) return;
    if (['ArrowLeft', 'ArrowRight', 'Home', 'End', 'Escape'].includes(event.key)) event.preventDefault();
    if (event.key === 'ArrowLeft') setHoverIndex((prev) => (prev == null ? count - 1 : Math.max(0, prev - 1)));
    else if (event.key === 'ArrowRight') setHoverIndex((prev) => (prev == null ? 0 : Math.min(count - 1, prev + 1)));
    else if (event.key === 'Home') setHoverIndex(0);
    else if (event.key === 'End') setHoverIndex(count - 1);
    else if (event.key === 'Escape') setHoverIndex(null);
  };

  const visibleMarkers = useMemo(() => markers.filter((m) => m.index >= 0 && m.index < count), [markers, count]);
  const renderMarkers = useMemo(() => {
    const maxMarkers = Math.max(1, Math.floor(innerW / 56));
    if (visibleMarkers.length <= maxMarkers) return visibleMarkers;
    if (maxMarkers === 1) return [visibleMarkers[visibleMarkers.length - 1]];
    const selected: ChartMarker[] = [];
    const used = new Set<number>();
    for (let slot = 0; slot < maxMarkers; slot++) {
      const targetX = MARGIN.left + (slot / (maxMarkers - 1)) * innerW;
      let best: ChartMarker | null = null;
      let bestDistance = Number.POSITIVE_INFINITY;
      for (const marker of visibleMarkers) {
        if (used.has(marker.index)) continue;
        const distance = Math.abs(xForIndex(marker.index) - targetX);
        if (distance < bestDistance) {
          best = marker;
          bestDistance = distance;
        }
      }
      if (best && !used.has(best.index)) {
        selected.push(best);
        used.add(best.index);
      }
    }
    const last = visibleMarkers[visibleMarkers.length - 1];
    if (!used.has(last.index)) selected[selected.length - 1] = last;
    return selected.sort((a, b) => a.index - b.index);
  }, [visibleMarkers, innerW, xForIndex]);

  const hoverMarker = hoverIndex != null ? visibleMarkers.find((m) => m.index === hoverIndex) ?? null : null;
  const hoverX = hoverIndex != null ? xForIndex(hoverIndex) : 0;
  const tooltipRows =
    hoverIndex != null ? series.map((s) => ({ label: s.label, color: s.color, value: s.values[hoverIndex] })) : [];

  return (
    <div className="chart-block">
      <div className="chart-legend">
        {series.map((s) => (
          <span key={s.label} className="legend-item">
            <span className={'legend-dot' + (s.dashed ? ' is-dashed' : '')} style={s.dashed ? undefined : { background: s.color }} />
            {s.label}
          </span>
        ))}
        {visibleMarkers.length > 0 ? (
          <span className="legend-item">
            <span className="legend-dot legend-dot-gc" />
            GC 事件
          </span>
        ) : null}
        <span className="legend-hint">悬停查看数值 · 点击图表后可用 ←/→ 键</span>
      </div>
      <div className="chart-wrap" ref={wrapRef} style={{ height }}>
        {count === 0 ? (
          <div className="chart-empty" style={{ height }}>{emptyText}</div>
        ) : (
          <>
            <svg
              width={width}
              height={height}
              viewBox={'0 0 ' + width + ' ' + height}
              role="img"
              aria-label="时间序列图表，可用左右方向键查看历史点"
              tabIndex={0}
              onPointerMove={(event) => handleMove(event.clientX, event.currentTarget)}
              onPointerDown={(event) => handleMove(event.clientX, event.currentTarget)}
              onPointerLeave={() => setHoverIndex(null)}
              onPointerCancel={() => setHoverIndex(null)}
              onKeyDown={handleKeyDown}
              onBlur={() => setHoverIndex(null)}
            >
              <defs>
                {series.map((s, index) => (
                  <linearGradient key={index} id={uid + '-fill-' + index} x1="0" y1="0" x2="0" y2="1">
                    <stop offset="0%" stopColor={s.color} stopOpacity="0.26" />
                    <stop offset="100%" stopColor={s.color} stopOpacity="0.02" />
                  </linearGradient>
                ))}
              </defs>

              {chart.ticks.map((tick, index) => {
                const y = yFor(tick);
                return (
                  <g key={index}>
                    <line
                      x1={MARGIN.left}
                      x2={MARGIN.left + innerW}
                      y1={y}
                      y2={y}
                      stroke="var(--chart-grid)"
                      strokeWidth={1}
                      strokeDasharray={index === 0 ? undefined : '3 4'}
                    />
                    <text
                      x={MARGIN.left - 8}
                      y={y + 3.5}
                      textAnchor="end"
                      fontSize="10"
                      fontFamily="var(--font-mono)"
                      fill="var(--chart-axis)"
                    >
                      {tickText(tick)}
                    </text>
                  </g>
                );
              })}

              {renderMarkers.map((marker) => {
                const mx = xForIndex(marker.index);
                const label = marker.label || 'GC';
                const showCount = marker.count != null && marker.count > 1;
                const anchor = mx > MARGIN.left + innerW - 26 ? 'end' : mx < MARGIN.left + 18 ? 'start' : 'middle';
                const labelX = anchor === 'end' ? mx - 4 : anchor === 'start' ? mx + 4 : mx;
                return (
                  <g key={'marker-' + marker.index} className="chart-marker">
                    <line
                      x1={mx}
                      x2={mx}
                      y1={MARGIN.top + 2}
                      y2={baselineY}
                      stroke="var(--chart-gc)"
                      strokeWidth={1.4}
                      strokeDasharray="4 3"
                      opacity={0.85}
                    />
                    <path
                      d={'M ' + (mx - 4.2).toFixed(1) + ' ' + (MARGIN.top - 7) + ' L ' + (mx + 4.2).toFixed(1) + ' ' + (MARGIN.top - 7) + ' L ' + mx.toFixed(1) + ' ' + (MARGIN.top + 1) + ' Z'}
                      fill="var(--chart-gc)"
                    />
                    <text
                      x={labelX}
                      y={MARGIN.top - 10}
                      textAnchor={anchor}
                      fontSize="9.5"
                      fontFamily="var(--font-mono)"
                      fontWeight="600"
                      fill="var(--chart-gc)"
                    >
                      {showCount ? label + '×' + marker.count : label}
                    </text>
                  </g>
                );
              })}

              {paths.map((segments, index) => (
                <g key={index}>
                  {segments.map((segment, segmentIndex) => (
                    <g key={segmentIndex}>
                      {segment.area ? <path d={segment.area} fill={'url(#' + uid + '-fill-' + index + ')'} /> : null}
                      <path
                        d={segment.line}
                        fill="none"
                        stroke={series[index].color}
                        strokeWidth={series[index].dashed ? 1.8 : 2}
                        strokeLinejoin="round"
                        strokeLinecap="round"
                        strokeDasharray={series[index].dashed ? '6 4' : undefined}
                      />
                      {segment.single ? <circle cx={segment.single.x} cy={segment.single.y} r={3.2} fill={series[index].color} /> : null}
                    </g>
                  ))}
                </g>
              ))}

              {count === 1 || !hasTimeSpan ? (
                <text
                  x={MARGIN.left + innerW / 2}
                  y={height - 6}
                  textAnchor="middle"
                  fontSize="10"
                  fontFamily="var(--font-mono)"
                  fill="var(--chart-axis)"
                >
                  {formatClock(endTime)}
                </text>
              ) : (
                <>
                  <text x={MARGIN.left} y={height - 6} textAnchor="start" fontSize="10" fontFamily="var(--font-mono)" fill="var(--chart-axis)">
                    {formatClock(startTime)}
                  </text>
                  <text x={MARGIN.left + innerW / 2} y={height - 6} textAnchor="middle" fontSize="10" fontFamily="var(--font-mono)" fill="var(--chart-axis)">
                    {formatClock(startTime + timeSpan / 2)}
                  </text>
                  <text x={MARGIN.left + innerW} y={height - 6} textAnchor="end" fontSize="10" fontFamily="var(--font-mono)" fill="var(--chart-axis)">
                    {formatClock(endTime)}
                  </text>
                </>
              )}

              {hoverIndex != null ? (
                <g>
                  <line
                    x1={hoverX}
                    x2={hoverX}
                    y1={MARGIN.top}
                    y2={baselineY}
                    stroke="var(--chart-hover)"
                    strokeWidth={1}
                    strokeDasharray="3 3"
                  />
                  {renderSeries.map((s, index) => {
                    const value = s.values[hoverIndex];
                    if (value == null || !Number.isFinite(value)) return null;
                    return (
                      <circle
                        key={index}
                        cx={hoverX}
                        cy={yFor(value)}
                        r={3.4}
                        fill="var(--surface)"
                        stroke={s.color}
                        strokeWidth={2}
                      />
                    );
                  })}
                </g>
              ) : null}
            </svg>

            {hoverIndex != null ? (
              <div
                className="chart-tip"
                style={{
                  left: hoverX > width * 0.62 ? hoverX - 12 : hoverX + 12,
                  transform: hoverX > width * 0.62 ? 'translateX(-100%)' : undefined
                }}
              >
                <div className="chart-tip-time">{formatClock(timestamps[hoverIndex])}</div>
                {tooltipRows.map((row) => (
                  <div className="chart-tip-row" key={row.label}>
                    <i style={{ background: row.color }} />
                    <span>{row.label}</span>
                    <b>{row.value == null || !Number.isFinite(row.value) ? '—' : valueText(row.value)}</b>
                  </div>
                ))}
                {hoverMarker ? (
                  <div className="chart-tip-gc">
                    <i style={{ background: 'var(--chart-gc)' }} />
                    <span>
                      GC 事件{hoverMarker.count != null ? ' +' + hoverMarker.count + ' 次' : ''}
                      {hoverMarker.timeMs != null ? ' · +' + hoverMarker.timeMs + ' ms' : ''}
                    </span>
                    {hoverMarker.detail ? <small>{hoverMarker.detail}</small> : null}
                  </div>
                ) : null}
              </div>
            ) : null}
          </>
        )}
      </div>
    </div>
  );
}

export default memo(TimeChart);
