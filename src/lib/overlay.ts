import { invoke } from '@tauri-apps/api/core';
import { emit } from '@tauri-apps/api/event';
import type { MemoryPool } from './parse';

export type OverlaySectionKey = 'heapTrend' | 'heapPools' | 'generations' | 'nonheapPools' | 'gcRate';
export type OverlayLayout = 'merged' | 'separate';

export interface OverlaySectionDef {
  key: OverlaySectionKey;
  label: string;
}

export const OVERLAY_SECTION_DEFS: OverlaySectionDef[] = [
  { key: 'heapTrend', label: '堆内存趋势' },
  { key: 'heapPools', label: '堆内存池' },
  { key: 'generations', label: '分代 / Metaspace' },
  { key: 'nonheapPools', label: '非堆内存池' },
  { key: 'gcRate', label: 'GC 频率' }
];

const OVERLAY_SECTIONS_KEY = 'jvm-tuner-overlay-sections';
const OVERLAY_LAYOUT_KEY = 'jvm-tuner-overlay-layout';
const VALID_KEYS = new Set<string>(OVERLAY_SECTION_DEFS.map((s) => s.key));

export function loadOverlaySections(): OverlaySectionKey[] {
  try {
    const raw = window.localStorage.getItem(OVERLAY_SECTIONS_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as unknown;
      if (Array.isArray(parsed)) {
        const list = parsed.filter((k): k is OverlaySectionKey => typeof k === 'string' && VALID_KEYS.has(k));
        const unique = OVERLAY_SECTION_DEFS.map((s) => s.key).filter((k) => list.includes(k));
        if (unique.length > 0) return unique;
      }
    }
  } catch {
    // ignore storage failures
  }
  return ['heapPools'];
}

export function saveOverlaySections(sections: OverlaySectionKey[]): void {
  try {
    window.localStorage.setItem(OVERLAY_SECTIONS_KEY, JSON.stringify(sections));
  } catch {
    // ignore storage failures
  }
}

export function loadOverlayLayout(): OverlayLayout {
  try {
    return window.localStorage.getItem(OVERLAY_LAYOUT_KEY) === 'separate' ? 'separate' : 'merged';
  } catch {
    return 'merged';
  }
}

export function saveOverlayLayout(layout: OverlayLayout): void {
  try {
    window.localStorage.setItem(OVERLAY_LAYOUT_KEY, layout);
  } catch {
    // ignore storage failures
  }
}

export interface OverlaySeries {
  label: string;
  color: string;
  values: Array<number | null>;
  area?: boolean;
  dashed?: boolean;
}

export interface OverlayMarker {
  index: number;
  label: string;
  detail?: string;
  count?: number;
  timeMs?: number;
}

export interface OverlayDataPayload {
  connected: boolean;
  targetName: string;
  targetPid: number | null;
  sections: OverlaySectionKey[];
  heapTrend?: {
    timestamps: number[];
    series: OverlaySeries[];
    markers: OverlayMarker[];
  };
  heapPools?: MemoryPool[];
  generations?: {
    timestamps: number[];
    series: OverlaySeries[];
  };
  nonheapPools?: MemoryPool[];
  gcRate?: {
    timestamps: number[];
    series: OverlaySeries[];
  };
}

export const OVERLAY_DATA_EVENT = 'overlay:data';
export const OVERLAY_READY_EVENT = 'overlay:ready';
export const OVERLAY_CLICK_THROUGH_EVENT = 'overlay:click-through';
export const OVERLAY_CLICK_THROUGH_CHANGED_EVENT = 'overlay:click-through-changed';
export const OVERLAY_CLOSED_EVENT = 'overlay:closed';

export async function syncOverlayWindows(layout: OverlayLayout, sections: OverlaySectionKey[]): Promise<void> {
  return invoke<void>('sync_overlay_windows', { layout, sections });
}

export async function closeOverlayWindow(label?: string): Promise<void> {
  return invoke<void>('close_overlay_window', { label: label ?? null });
}

export async function setOverlayClickThrough(ignore: boolean): Promise<void> {
  return invoke<void>('set_overlay_click_through', { ignore });
}

export async function startOverlayDrag(): Promise<void> {
  return invoke<void>('start_overlay_drag');
}

export async function resizeOverlay(label: string, height: number): Promise<void> {
  return invoke<void>('resize_overlay', { label, height });
}

export async function emitOverlayReady(windowLabel: string): Promise<void> {
  await emit(OVERLAY_READY_EVENT, windowLabel);
}
