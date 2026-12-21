import { useEffect, useRef, useState, type MouseEvent as ReactMouseEvent } from 'react';
import { listen, emit, type UnlistenFn } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { LayoutPanelTop, MousePointer2, X } from 'lucide-react';
import TimeChart from './TimeChart';
import { sortPoolsForDisplay } from './PoolsPanel';
import { classifyPool } from '../lib/metrics';
import { formatMiB, prettyPoolName } from '../lib/format';
import { isTauriRuntime } from '../lib/arthas';
import type { MemoryPool } from '../lib/parse';
import {
  OVERLAY_CLICK_THROUGH_CHANGED_EVENT,
  OVERLAY_CLICK_THROUGH_EVENT,
  OVERLAY_CLOSED_EVENT,
  OVERLAY_DATA_EVENT,
  closeOverlayWindow,
  emitOverlayReady,
  resizeOverlay,
  setOverlayClickThrough,
  type OverlayDataPayload,
  type OverlaySectionKey
} from '../lib/overlay';

type ResizeDirection = 'North' | 'South' | 'East' | 'West' | 'NorthEast' | 'NorthWest' | 'SouthEast' | 'SouthWest';

const RESIZE_HANDLES: Array<{ dir: ResizeDirection; className: string }> = [
  { dir: 'North', className: 'ov-resize-n' },
  { dir: 'South', className: 'ov-resize-s' },
  { dir: 'East', className: 'ov-resize-e' },
  { dir: 'West', className: 'ov-resize-w' },
  { dir: 'NorthEast', className: 'ov-resize-ne' },
  { dir: 'NorthWest', className: 'ov-resize-nw' },
  { dir: 'SouthEast', className: 'ov-resize-se' },
  { dir: 'SouthWest', className: 'ov-resize-sw' }
];

function poolColor(name: string): string {
  const role = classifyPool(name);
  if (role === 'eden') return 'var(--chart-eden)';
  if (role === 'survivor') return 'var(--chart-heap)';
  if (role === 'old') return 'var(--chart-old)';
  if (role === 'metaspace') return 'var(--chart-meta)';
  if (role === 'ccs') return 'var(--chart-eden)';
  return 'var(--chart-heap)';
}

function OverlayPools({ pools }: { pools: MemoryPool[] }) {
  const ordered = sortPoolsForDisplay(pools);
  if (ordered.length === 0) return <div className="ov-pool-empty">暂无内存池数据</div>;
  return (
    <div className="ov-pools">
      {ordered.map((pool) => {
        const denom = pool.max ?? pool.total;
        const ratio = denom > 0 ? Math.max(0, Math.min(1, pool.used / denom)) : 0;
        return (
          <div key={pool.name} className="ov-pool-row">
            <div className="ov-pool-head">
              <span className="ov-pool-name" title={pool.name}>{prettyPoolName(pool.name)}</span>
              <span className="ov-pool-val">
                {formatMiB(pool.used)} / {pool.max != null ? formatMiB(pool.max) : formatMiB(pool.total)}
              </span>
            </div>
            <div className="ov-bar">
              <div className="ov-bar-fill" style={{ width: ratio * 100 + '%', background: poolColor(pool.name) }} />
            </div>
          </div>
        );
      })}
    </div>
  );
}

const formatMiBValue = (v: number) => (v >= 1024 ? (v / 1024).toFixed(1) + 'G' : Math.round(v) + 'M');
const formatRateValue = (v: number) => (v >= 10 ? Math.round(v).toString() : v.toFixed(1));

export default function OverlayApp({ windowLabel }: { windowLabel: string }) {
  const separateSection: OverlaySectionKey | null = windowLabel.startsWith('overlay-')
    ? (windowLabel.slice('overlay-'.length) as OverlaySectionKey)
    : null;
  const [payload, setPayload] = useState<OverlayDataPayload | null>(null);
  const [clickThrough, setClickThroughState] = useState(false);
  const [manualResize, setManualResize] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const manualResizeRef = useRef(false);

  useEffect(() => {
    if (!isTauriRuntime()) return;
    let disposed = false;
    const unlisteners: UnlistenFn[] = [];
    const setup = async () => {
      try {
        const offData = await listen<OverlayDataPayload>(OVERLAY_DATA_EVENT, (event) => {
          if (!disposed) setPayload(event.payload);
        });
        const offThrough = await listen<boolean>(OVERLAY_CLICK_THROUGH_EVENT, (event) => {
          if (!disposed) setClickThroughState(event.payload);
        });
        if (disposed) {
          offData();
          offThrough();
          return;
        }
        unlisteners.push(offData, offThrough);
        await emitOverlayReady(windowLabel);
      } catch {
        // overlay will receive the next broadcast when the main window emits
      }
    };
    void setup();
    return () => {
      disposed = true;
      for (const off of unlisteners) off();
    };
  }, [windowLabel]);

  useEffect(() => {
    const node = rootRef.current;
    if (!node || !isTauriRuntime() || manualResizeRef.current) return;
    let lastHeight = 0;
    const pushHeight = () => {
      const height = Math.ceil(node.getBoundingClientRect().height);
      const clamped = Math.max(80, Math.min(height, 1100));
      if (Math.abs(clamped - lastHeight) > 1) {
        lastHeight = clamped;
        void resizeOverlay(windowLabel, clamped).catch(() => undefined);
      }
    };
    pushHeight();
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', pushHeight);
      return () => window.removeEventListener('resize', pushHeight);
    }
    const observer = new ResizeObserver(pushHeight);
    observer.observe(node);
    return () => observer.disconnect();
  }, [manualResize, windowLabel]);

  const toggleThrough = async () => {
    const next = !clickThrough;
    try {
      await setOverlayClickThrough(next);
      setClickThroughState(next);
      await emit(OVERLAY_CLICK_THROUGH_CHANGED_EVENT, next);
    } catch {
      // ignore transient errors while closing
    }
  };

  const closeOverlay = async () => {
    try {
      await emit(OVERLAY_CLOSED_EVENT, windowLabel);
    } catch {
      // ignore
    }
    try {
      await closeOverlayWindow(windowLabel);
    } catch {
      // ignore
    }
  };

  const startWindowDrag = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    const target = event.target as HTMLElement | null;
    if (target && target.closest('button, input, textarea, select, .ov-resize-handle')) return;
    event.preventDefault();
    void getCurrentWindow().startDragging().catch(() => undefined);
  };

  const beginResize = (dir: ResizeDirection) => (event: ReactMouseEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    manualResizeRef.current = true;
    setManualResize(true);
    void getCurrentWindow().startResizeDragging(dir).catch(() => undefined);
  };

  const selectedSections = payload?.sections ?? [];
  const sections = separateSection
    ? selectedSections.filter((key) => key === separateSection)
    : selectedSections;
  const ready = !!payload?.connected;
  return (
    <div
      ref={rootRef}
      className={'ov-root' + (clickThrough ? ' is-through' : '') + (manualResize ? ' is-manual' : '')}
      onMouseDown={startWindowDrag}
    >
      <div className="ov-toolbar">
        <div className="ov-drag" title="按住悬浮窗任意空白处即可拖动">
          <LayoutPanelTop size={12} />
          <span>JVM Tuner</span>
          <span className="ov-drag-hint">按住拖动</span>
        </div>
        <div className="ov-toolbar-actions">
          <button type="button" onClick={() => void toggleThrough()} title="开启鼠标穿透后，点击会直接落到游戏/桌面">
            <MousePointer2 size={12} />
            <span>穿透</span>
          </button>
          <button type="button" onClick={() => void closeOverlay()} title="关闭悬浮窗" aria-label="关闭悬浮窗">
            <X size={13} />
          </button>
        </div>
      </div>

      {!ready ? (
        <div className="ov-empty">
          {payload?.targetPid ? '等待当前 JVM 的采样数据…' : '等待主窗口连接 JVM，并在「悬浮窗」菜单勾选要展示的内容'}
        </div>
      ) : sections.length === 0 ? (
        <div className="ov-empty">请在主窗口「悬浮窗」菜单勾选展示内容</div>
      ) : (
        <div className="ov-sections">
          {sections.includes('heapTrend') && payload?.heapTrend ? (
            <section className="ov-section">
              <div className="ov-title">堆内存趋势（MiB）</div>
              <TimeChart
                timestamps={payload.heapTrend.timestamps}
                series={payload.heapTrend.series}
                markers={payload.heapTrend.markers}
                height={138}
                formatValue={formatMiBValue}
              />
            </section>
          ) : null}
          {sections.includes('heapPools') && payload?.heapPools ? (
            <section className="ov-section">
              <div className="ov-title">堆内存池</div>
              <OverlayPools pools={payload.heapPools} />
            </section>
          ) : null}
          {sections.includes('generations') && payload?.generations ? (
            <section className="ov-section">
              <div className="ov-title">分代 / Metaspace（MiB）</div>
              <TimeChart
                timestamps={payload.generations.timestamps}
                series={payload.generations.series}
                height={120}
                formatValue={formatMiBValue}
              />
            </section>
          ) : null}
          {sections.includes('nonheapPools') && payload?.nonheapPools ? (
            <section className="ov-section">
              <div className="ov-title">非堆内存池</div>
              <OverlayPools pools={payload.nonheapPools} />
            </section>
          ) : null}
          {sections.includes('gcRate') && payload?.gcRate ? (
            <section className="ov-section">
              <div className="ov-title">GC 频率（次/分钟）</div>
              <TimeChart
                timestamps={payload.gcRate.timestamps}
                series={payload.gcRate.series}
                height={118}
                formatValue={formatRateValue}
              />
            </section>
          ) : null}
        </div>
      )}
      {RESIZE_HANDLES.map((handle) => (
        <div
          key={handle.dir}
          className={'ov-resize-handle ' + handle.className}
          onMouseDown={beginResize(handle.dir)}
          title="拖动边缘调整悬浮窗大小"
        />
      ))}
    </div>
  );
}
