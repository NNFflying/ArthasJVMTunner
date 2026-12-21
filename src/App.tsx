import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { emit, emitTo, listen, type UnlistenFn } from '@tauri-apps/api/event';
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  Cpu,
  Download,
  LayoutPanelTop,
  Pause,
  Play,
  RefreshCw,
  Moon,
  Settings,
  Sparkles,
  Sun
} from 'lucide-react';
import TimeChart, { type ChartSeries } from './components/TimeChart';
import { PoolsPanel } from './components/PoolsPanel';
import JvmPicker from './components/JvmPicker';
import AiSettings from './components/AiSettings';
import { AdviceCard, RecommendationCard } from './components/RecommendationCard';
import {
  aiChat,
  attachJvm,
  arthasExec,
  detachJvm,
  errorMessage,
  isTauriRuntime,
  listJavaProcesses,
  saveReport,
  type AiConfig,
  type JavaProcess
} from './lib/arthas';
import {
  analyzeWindow,
  buildGcMarkers,
  buildGcRateSeries,
  buildPoolSeries,
  visibleSamples
} from './lib/metrics';
import { parseDashboardEvent, parseJvmInfo, parseVmOptions, vmOptionMap, type DashboardSample, type JvmInfo } from './lib/parse';
import { buildRecommendations } from './lib/rules';
import { buildDeltaDigestMarkdown, buildDigestMarkdown, buildReportMarkdown } from './lib/digest';
import { TrendArchive } from './lib/trend';
import {
  OVERLAY_CLICK_THROUGH_CHANGED_EVENT,
  OVERLAY_CLICK_THROUGH_EVENT,
  OVERLAY_CLOSED_EVENT,
  OVERLAY_DATA_EVENT,
  OVERLAY_READY_EVENT,
  OVERLAY_SECTION_DEFS,
  closeOverlayWindow,
  loadOverlayLayout,
  loadOverlaySections,
  saveOverlayLayout,
  saveOverlaySections,
  setOverlayClickThrough,
  syncOverlayWindows,
  type OverlayDataPayload,
  type OverlayLayout,
  type OverlaySectionKey
} from './lib/overlay';
import {
  AI_EXTRA_PRESETS,
  AI_SYSTEM_PROMPT,
  buildAiDeltaUserPrompt,
  buildAiUserPrompt,
  isAiConfigured,
  loadAiConfig,
  loadExtraPrompt,
  parseAiAdvice,
  saveAiConfig,
  saveExtraPrompt,
  type AiAdvice
} from './lib/ai';
import {
  formatBytes,
  formatDateTime,
  formatDuration,
  formatMiB,
  formatMs,
  formatPercent,
  shortProcessName,
  uniqueCollectorNames
} from './lib/format';

const MAX_SAMPLES = 1800; // 30 minutes at 1 sample/sec
const SAMPLE_INTERVAL_MS = 1000;
const CHART_WINDOW_MS = 300_000;
const JVM_INFO_REFRESH_MS = 5 * 60_000;

function samplingDelayMs(errorStreak: number): number {
  if (errorStreak < 3) return SAMPLE_INTERVAL_MS;
  return Math.min(15_000, SAMPLE_INTERVAL_MS * 2 ** Math.min(errorStreak - 2, 4));
}

function withSamplingRetryMessage(message: string, errorStreak: number): string {
  if (errorStreak < 3) return message;
  return message + '（连续 ' + errorStreak + ' 次采样失败，' + samplingDelayMs(errorStreak) / 1000 + ' 秒后重试）';
}

const formatChartMiB = (v: number) => (v >= 1024 ? (v / 1024).toFixed(1) + 'G' : Math.round(v) + 'M');
const formatChartRate = (v: number) => (v >= 10 ? Math.round(v).toString() : v.toFixed(1));

type Theme = 'light' | 'dark';
const THEME_KEY = 'jvm-tuner-theme';

function initialTheme(): Theme {
  try {
    const saved = window.localStorage.getItem(THEME_KEY);
    if (saved === 'light' || saved === 'dark') return saved;
  } catch {
    // localStorage can be unavailable in hardened webviews
  }
  return 'light';
}

interface Connection {
  pid: number;
  name: string;
  baseUrl: string;
  arthasVersion: string;
}

interface AiState {
  status: 'idle' | 'loading' | 'done' | 'error';
  raw: string | null;
  model: string | null;
  error: string | null;
  advice: AiAdvice | null;
  promptTokens: number | null;
  completionTokens: number | null;
  contextUsed: boolean;
  contextTurns: number | null;
}

const EMPTY_AI_STATE: AiState = {
  status: 'idle',
  raw: null,
  model: null,
  error: null,
  advice: null,
  promptTokens: null,
  completionTokens: null,
  contextUsed: false,
  contextTurns: null
};

function copyWithFallback(text: string): boolean {
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      void navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // fall through
  }
  try {
    const area = document.createElement('textarea');
    area.value = text;
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(area);
    return ok;
  } catch {
    return false;
  }
}

export default function App() {
  const [connection, setConnection] = useState<Connection | null>(null);
  const [samples, setSamples] = useState<DashboardSample[]>([]);
  const [paused, setPaused] = useState(false);
  const [samplingError, setSamplingError] = useState<string | null>(null);
  const [jvmInfo, setJvmInfo] = useState<JvmInfo | null>(null);

  const [pickerOpen, setPickerOpen] = useState(false);
  const [processes, setProcesses] = useState<JavaProcess[]>([]);
  const [javaHome, setJavaHome] = useState<string | null>(null);
  const [loadingList, setLoadingList] = useState(false);
  const [pickError, setPickError] = useState<string | null>(null);
  const [busyPid, setBusyPid] = useState<number | null>(null);

  const [settingsOpen, setSettingsOpen] = useState(false);
  const [aiConfig, setAiConfig] = useState<AiConfig>(() => loadAiConfig());
  const [aiState, setAiState] = useState<AiState>(EMPTY_AI_STATE);
  const [extraPrompt, setExtraPrompt] = useState<string>(() => loadExtraPrompt());

  const [digestOpen, setDigestOpen] = useState(false);
  const [digestText, setDigestText] = useState('');
  const [toast, setToast] = useState<string | null>(null);
  const [theme, setTheme] = useState<Theme>(() => initialTheme());
  const [overlaySections, setOverlaySections] = useState<OverlaySectionKey[]>(() => loadOverlaySections());
  const [overlayLayout, setOverlayLayout] = useState<OverlayLayout>(() => loadOverlayLayout());
  const [overlayMenuOpen, setOverlayMenuOpen] = useState(false);
  const [overlayClickThrough, setOverlayClickThroughState] = useState(false);
  const [overlayTargets, setOverlayTargets] = useState<string[]>([]);

  const sampleIdRef = useRef(0);
  const toastTimer = useRef<number | null>(null);
  /** Per-JVM baseline sample time of the last successful AI analysis (single app launch). */
  const lastAiSampleAtRef = useRef<Map<number, number>>(new Map());
  /** Bounded multi-resolution trend archive for long-running sessions. */
  const trendArchiveRef = useRef<TrendArchive | null>(null);
  if (!trendArchiveRef.current) trendArchiveRef.current = new TrendArchive();
  const overlayEmitterRef = useRef<() => void>(() => undefined);

  const notify = useCallback((message: string) => {
    setToast(message);
    if (toastTimer.current) window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(null), 3600);
  }, []);

  useEffect(
    () => () => {
      if (toastTimer.current) window.clearTimeout(toastTimer.current);
    },
    []
  );

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    try {
      window.localStorage.setItem(THEME_KEY, theme);
    } catch {
      // ignore storage failures
    }
  }, [theme]);

  useEffect(() => {
    saveExtraPrompt(extraPrompt);
  }, [extraPrompt]);

  useEffect(() => {
    saveOverlaySections(overlaySections);
  }, [overlaySections]);

  useEffect(() => {
    saveOverlayLayout(overlayLayout);
  }, [overlayLayout]);

  const toggleExtraPhrase = useCallback((phrase: string) => {
    setExtraPrompt((prev) => {
      const parts = prev.split(/[；;]/).map((p) => p.trim()).filter(Boolean);
      if (parts.includes(phrase)) return parts.filter((p) => p !== phrase).join('；');
      return [...parts, phrase].join('；');
    });
  }, []);

  const syncOverlay = useCallback(
    async (layout: OverlayLayout, sections: OverlaySectionKey[]) => {
      if (!isTauriRuntime()) {
        notify('悬浮窗仅桌面应用可用');
        return;
      }
      try {
        await syncOverlayWindows(layout, sections);
        setOverlayTargets(layout === 'separate' ? sections.map((key) => 'overlay-' + key) : ['overlay']);
      } catch (err) {
        notify('悬浮窗更新失败：' + errorMessage(err));
      }
    },
    [notify]
  );

  const toggleOverlaySection = useCallback(
    (key: OverlaySectionKey) => {
      const nextSet = new Set(overlaySections);
      if (nextSet.has(key)) nextSet.delete(key);
      else nextSet.add(key);
      const next = OVERLAY_SECTION_DEFS.map((s) => s.key).filter((k) => nextSet.has(k));
      setOverlaySections(next);
      void syncOverlay(overlayLayout, next);
    },
    [overlaySections, overlayLayout, syncOverlay]
  );

  const changeOverlayLayout = useCallback(
    (next: OverlayLayout) => {
      setOverlayLayout(next);
      void syncOverlay(next, overlaySections);
    },
    [overlaySections, syncOverlay]
  );

  const showOverlay = useCallback(async () => {
    await syncOverlay(overlayLayout, overlaySections);
  }, [syncOverlay, overlayLayout, overlaySections]);

  const closeOverlay = useCallback(async () => {
    if (!isTauriRuntime()) return;
    try {
      await closeOverlayWindow();
    } catch (err) {
      notify('悬浮窗关闭失败：' + errorMessage(err));
    }
    setOverlayTargets([]);
    setOverlayClickThroughState(false);
  }, [notify]);

  const applyOverlayClickThrough = useCallback(
    async (next: boolean) => {
      if (!isTauriRuntime()) return;
      try {
        await setOverlayClickThrough(next);
        setOverlayClickThroughState(next);
        await emit(OVERLAY_CLICK_THROUGH_EVENT, next);
      } catch (err) {
        notify('鼠标穿透设置失败：' + errorMessage(err));
      }
    },
    [notify]
  );

  const copyText = useCallback(
    (text: string) => {
      const ok = copyWithFallback(text);
      notify(ok ? '已复制：' + (text.length > 60 ? text.slice(0, 60) + '…' : text) : '复制失败，请手动选择文本复制');
    },
    [notify]
  );

  const refreshProcesses = useCallback(async () => {
    setLoadingList(true);
    setPickError(null);
    try {
      const result = await listJavaProcesses();
      setProcesses(Array.isArray(result.processes) ? result.processes : []);
      setJavaHome(result.javaHome ?? null);
    } catch (err) {
      setProcesses([]);
      setJavaHome(null);
      setPickError(errorMessage(err));
    } finally {
      setLoadingList(false);
    }
  }, []);

  const openPicker = useCallback(() => {
    setPickError(null);
    setPickerOpen(true);
    void refreshProcesses();
  }, [refreshProcesses]);

  useEffect(() => {
    if (isTauriRuntime()) openPicker();
  }, [openPicker]);

  const selectProcess = useCallback(
    async (proc: JavaProcess) => {
      setBusyPid(proc.pid);
      setPickError(null);
      try {
        const result = await attachJvm(proc.pid);
        setConnection({ pid: proc.pid, name: proc.name, baseUrl: result.baseUrl, arthasVersion: result.version });
        setSamples([]);
        trendArchiveRef.current?.reset();
        setJvmInfo(null);
        setSamplingError(null);
        setPaused(false);
        setAiState(EMPTY_AI_STATE);
        setPickerOpen(false);
        notify('已连接 PID ' + proc.pid + ' · ' + result.baseUrl + ' · Arthas ' + result.version);
      } catch (err) {
        setPickError(errorMessage(err));
      } finally {
        setBusyPid(null);
      }
    },
    [notify]
  );

  const disconnect = useCallback(() => {
    if (!connection) return;
    setConnection(null);
    setSamples([]);
    trendArchiveRef.current?.reset();
    setJvmInfo(null);
    setSamplingError(null);
    setAiState(EMPTY_AI_STATE);
    setDigestOpen(false);
    void detachJvm().catch(() => undefined);
    notify('已断开并停止本应用启动的 Arthas');
  }, [connection, notify]);

  // Sampling loop: one structured dashboard sample per second.
  useEffect(() => {
    if (!connection || paused) return;
    const baseUrl = connection.baseUrl;
    let cancelled = false;
    let timer: number | null = null;
    let errorStreak = 0;

    const tick = async () => {
      if (cancelled) return;
      const started = Date.now();
      try {
        const outcome = await arthasExec(baseUrl, 'dashboard -n 1 -i 500', 6000);
        if (cancelled) return;
        const event = outcome.results.find((r) => r.type === 'dashboard');
        const sample = event ? parseDashboardEvent(event, Date.now(), ++sampleIdRef.current) : null;
        if (sample) {
          errorStreak = 0;
          setSamplingError(null);
          trendArchiveRef.current?.addSample(sample);
          setSamples((prev) => {
            const next = [...prev, sample];
            if (next.length > MAX_SAMPLES) next.splice(0, next.length - MAX_SAMPLES);
            return next;
          });
        } else {
          errorStreak += 1;
          const statusEvent = outcome.results.find((r) => r.type === 'status');
          const messageEvent = outcome.results.find((r) => r.type === 'message');
          const detail =
            (statusEvent && typeof statusEvent.message === 'string' && statusEvent.message) ||
            (messageEvent && typeof messageEvent.message === 'string' && messageEvent.message) ||
            'dashboard 未返回 dashboard 事件';
          setSamplingError(withSamplingRetryMessage(detail, errorStreak));
        }
      } catch (err) {
        if (cancelled) return;
        errorStreak += 1;
        setSamplingError(withSamplingRetryMessage(errorMessage(err), errorStreak));
      } finally {
        if (!cancelled) {
          const elapsed = Date.now() - started;
          const delay = errorStreak >= 3
            ? samplingDelayMs(errorStreak)
            : Math.max(250, SAMPLE_INTERVAL_MS - elapsed);
          timer = window.setTimeout(tick, delay);
        }
      }
    };

    void tick();
    return () => {
      cancelled = true;
      if (timer != null) window.clearTimeout(timer);
    };
  }, [connection, paused]);

  // Fetch JVM arguments / collectors once every five minutes (needed for -Xmx/-Xms & collector advice).
  useEffect(() => {
    if (!connection) return;
    const baseUrl = connection.baseUrl;
    let cancelled = false;
    const load = async () => {
      try {
        const [jvmOutcome, vmOptionOutcome] = await Promise.all([
          arthasExec(baseUrl, 'jvm', 8000),
          arthasExec(baseUrl, 'vmoption', 8000).catch(() => null)
        ]);
        if (cancelled) return;
        const info = parseJvmInfo(jvmOutcome.results, Date.now());
        const options = vmOptionOutcome ? vmOptionMap(parseVmOptions(vmOptionOutcome.results)) : {};
        if (info) {
          setJvmInfo({ ...info, options });
        } else if (Object.keys(options).length > 0) {
          setJvmInfo({
            fetchedAt: Date.now(),
            inputArguments: [],
            collectors: [],
            heapMax: null,
            heapUsed: null,
            nonheapMax: null,
            javaVersion: null,
            options
          });
        }
      } catch {
        // jvm / vmoption failures are non-fatal; dashboard sampling keeps working
      }
    };
    void load();
    const timer = window.setInterval(() => void load(), JVM_INFO_REFRESH_MS);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [connection]);

  const latest = samples.length > 0 ? samples[samples.length - 1] : null;
  const spanMs = samples.length >= 2 ? samples[samples.length - 1].receivedAt - samples[0].receivedAt : 0;

  const recentStats = useMemo(() => (samples.length >= 2 ? analyzeWindow(samples, 60_000) : null), [samples]);
  const diagnosisWindowMs = spanMs >= 300_000 ? 300_000 : 0;
  const diagnosisStats = useMemo(
    () => (samples.length >= 2 ? analyzeWindow(samples, diagnosisWindowMs) : null),
    [samples, diagnosisWindowMs]
  );
  const recommendations = useMemo(
    () => (diagnosisStats ? buildRecommendations(diagnosisStats, { jvmInfo }) : []),
    [diagnosisStats, jvmInfo]
  );

  const chartSamples = useMemo(() => visibleSamples(samples, CHART_WINDOW_MS), [samples]);
  const poolSeries = useMemo(() => buildPoolSeries(chartSamples), [chartSamples]);
  const gcRates = useMemo(() => buildGcRateSeries(chartSamples), [chartSamples]);
  const gcMarkers = useMemo(() => buildGcMarkers(chartSamples), [chartSamples]);

  const heapMaxBytes = poolSeries.heapMax ?? recentStats?.heapMax ?? jvmInfo?.heapMax ?? null;
  const heapChartSeries: ChartSeries[] = useMemo(
    () => [
      { label: '已用堆', color: 'var(--chart-heap)', values: poolSeries.heapUsed.map((v) => v / 1048576), area: true },
      { label: '已提交', color: 'var(--chart-heap-2)', values: poolSeries.heapCommitted.map((v) => v / 1048576), area: false, dashed: true }
    ],
    [poolSeries]
  );

  const poolChartSeries: ChartSeries[] = useMemo(
    () => [
      { label: '老年代', color: 'var(--chart-old)', values: poolSeries.oldGen.map((v) => (v == null ? null : v / 1048576)), area: false },
      { label: 'Eden', color: 'var(--chart-eden)', values: poolSeries.eden.map((v) => (v == null ? null : v / 1048576)), area: false },
      { label: 'Metaspace', color: 'var(--chart-meta)', values: poolSeries.metaspace.map((v) => (v == null ? null : v / 1048576)), area: false }
    ],
    [poolSeries]
  );

  const gcChartSeries: ChartSeries[] = useMemo(
    () => [
      { label: '年轻代 GC（次/分）', color: 'var(--chart-gc-young)', values: gcRates.youngPerMin, area: false },
      { label: '老年代 GC（次/分）', color: 'var(--chart-gc-old)', values: gcRates.oldPerMin, area: false }
    ],
    [gcRates]
  );

  const targetInfo = useMemo(() => {
    if (!connection) return null;
    return { pid: connection.pid, name: connection.name, baseUrl: connection.baseUrl };
  }, [connection]);

  const emitOverlayData = useCallback(() => {
    if (!isTauriRuntime() || overlayTargets.length === 0) return;
    const basePayload = {
      connected: !!connection && !!latest,
      targetName: connection?.name ?? '',
      targetPid: connection?.pid ?? null
    };

    const emitForSections = (label: string, sections: OverlaySectionKey[]) => {
      const payload: OverlayDataPayload = {
        ...basePayload,
        sections
      };
      if (sections.includes('heapTrend')) {
        payload.heapTrend = {
          timestamps: poolSeries.timestamps,
          series: heapChartSeries.map((s) => ({ label: s.label, color: s.color, values: s.values, area: s.area, dashed: s.dashed })),
          markers: gcMarkers
        };
      }
      if (sections.includes('heapPools')) {
        payload.heapPools = latest?.heapPools ?? [];
      }
      if (sections.includes('generations')) {
        payload.generations = {
          timestamps: poolSeries.timestamps,
          series: poolChartSeries.map((s) => ({ label: s.label, color: s.color, values: s.values, area: s.area, dashed: s.dashed }))
        };
      }
      if (sections.includes('nonheapPools')) {
        payload.nonheapPools = latest?.nonheapPools ?? [];
      }
      if (sections.includes('gcRate')) {
        payload.gcRate = {
          timestamps: gcRates.timestamps,
          series: gcChartSeries.map((s) => ({ label: s.label, color: s.color, values: s.values, area: s.area, dashed: s.dashed }))
        };
      }
      void emitTo(label, OVERLAY_DATA_EVENT, payload).catch(() => undefined);
    };

    for (const label of overlayTargets) {
      if (label.startsWith('overlay-')) {
        const key = label.slice('overlay-'.length) as OverlaySectionKey;
        emitForSections(label, overlaySections.filter((section) => section === key));
      } else {
        emitForSections(label, overlaySections);
      }
    }
  }, [overlayTargets, connection, latest, overlaySections, poolSeries, heapChartSeries, gcMarkers, poolChartSeries, gcChartSeries, gcRates]);

  useEffect(() => {
    overlayEmitterRef.current = emitOverlayData;
    emitOverlayData();
  }, [emitOverlayData]);

  useEffect(() => {
    if (!isTauriRuntime()) return;
    let disposed = false;
    const unlisteners: UnlistenFn[] = [];
    const setup = async () => {
      try {
        const offReady = await listen<string>(OVERLAY_READY_EVENT, (event) => {
          const label = event.payload;
          if (disposed || typeof label !== 'string' || !label) return;
          setOverlayTargets((prev) => (prev.includes(label) ? prev : [...prev, label]));
          overlayEmitterRef.current();
        });
        const offThrough = await listen<boolean>(OVERLAY_CLICK_THROUGH_CHANGED_EVENT, (event) => {
          if (!disposed) setOverlayClickThroughState(event.payload);
        });
        const offClosed = await listen<string | null>(OVERLAY_CLOSED_EVENT, (event) => {
          if (disposed) return;
          const label = typeof event.payload === 'string' && event.payload ? event.payload : null;
          setOverlayTargets((prev) => (label ? prev.filter((target) => target !== label) : []));
        });
        if (disposed) {
          offReady();
          offThrough();
          offClosed();
          return;
        }
        unlisteners.push(offReady, offThrough, offClosed);
      } catch {
        // ignore event listener failures
      }
    };
    void setup();
    return () => {
      disposed = true;
      for (const off of unlisteners) off();
    };
  }, []);

  useEffect(() => {
    if (overlayTargets.length === 0) setOverlayClickThroughState(false);
  }, [overlayTargets.length]);

  const buildDigestNow = useCallback(() => {
    if (!targetInfo) return '';
    const trend = trendArchiveRef.current?.snapshot();
    return buildDigestMarkdown({ samples, jvmInfo, recommendations, target: targetInfo, trend });
  }, [samples, jvmInfo, recommendations, targetInfo]);

  const buildDeltaDigestNow = useCallback(
    (sinceAt: number | null) => {
      if (!targetInfo) return '';
      const trend = trendArchiveRef.current?.snapshot();
      return buildDeltaDigestMarkdown({ samples, jvmInfo, recommendations, target: targetInfo, sinceAt, trend });
    },
    [samples, jvmInfo, recommendations, targetInfo]
  );

  const openDigest = useCallback(() => {
    if (!connection) return;
    setDigestText(buildDigestNow());
    setDigestOpen(true);
  }, [connection, buildDigestNow]);

  const runAi = useCallback(async () => {
    if (!connection || !isAiConfigured(aiConfig)) return;
    const pid = connection.pid;
    const digest = buildDigestNow();
    const sinceAt = lastAiSampleAtRef.current.get(pid) ?? null;
    const deltaDigest = buildDeltaDigestNow(sinceAt);
    const analyzedAt = samples.length > 0 ? samples[samples.length - 1].receivedAt : Date.now();
    setAiState({ ...EMPTY_AI_STATE, status: 'loading' });
    try {
      const res = await aiChat({
        protocol: aiConfig.protocol,
        baseUrl: aiConfig.baseUrl,
        apiKey: aiConfig.apiKey,
        model: aiConfig.model,
        systemPrompt: AI_SYSTEM_PROMPT,
        userPrompt: buildAiUserPrompt(digest, extraPrompt),
        deltaPrompt: buildAiDeltaUserPrompt(deltaDigest, extraPrompt),
        contextPid: pid,
        processName: connection.name,
        disableThinking: aiConfig.protocol === 'anthropic' ? aiConfig.disableThinking === true : false,
        temperature: 0.2,
        maxTokens: aiConfig.protocol === 'anthropic' ? 8192 : 2000,
        timeoutMs: 120000
      });
      lastAiSampleAtRef.current.set(pid, analyzedAt);
      setAiState({
        status: 'done',
        raw: res.content,
        model: res.model ?? aiConfig.model,
        error: null,
        advice: parseAiAdvice(res.content),
        promptTokens: res.promptTokens,
        completionTokens: res.completionTokens,
        contextUsed: res.contextUsed ?? false,
        contextTurns: res.contextTurns ?? null
      });
    } catch (err) {
      setAiState({ ...EMPTY_AI_STATE, status: 'error', error: errorMessage(err) });
    }
  }, [connection, aiConfig, buildDigestNow, buildDeltaDigestNow, extraPrompt, samples]);

  const handleExport = useCallback(async () => {
    if (!connection || !targetInfo) return;
    try {
      const content = buildReportMarkdown(
        { samples, jvmInfo, recommendations, target: targetInfo },
        aiState.status === 'done' ? aiState.raw : null,
        aiState.model
      );
      const filename = 'jvm-tuning-report-' + formatDateTime(Date.now()) + '.md';
      const path = await saveReport(filename, content);
      notify('报告已保存：' + path);
    } catch (err) {
      notify('导出失败：' + errorMessage(err));
    }
  }, [connection, targetInfo, samples, jvmInfo, recommendations, aiState, notify]);

  const handleSaveAiConfig = useCallback(
    (next: AiConfig) => {
      setAiConfig(next);
      saveAiConfig(next);
      setSettingsOpen(false);
      notify(isAiConfigured(next) ? 'AI 设置已保存' : 'AI 设置已保存（未完整配置，暂不使用 AI）');
    },
    [notify]
  );

  const aiConfigured = isAiConfigured(aiConfig);
  const aiHost = useMemo(() => {
    try {
      return new URL(aiConfig.baseUrl).host;
    } catch {
      return aiConfig.baseUrl;
    }
  }, [aiConfig.baseUrl]);

  const heapRatio = latest && heapMaxBytes && heapMaxBytes > 0 ? latest.heapUsed / heapMaxBytes : null;
  const latestMeta = latest ? latest.nonheapPools.find((p) => p.name.toLowerCase().includes('metaspace')) ?? null : null;
  const runtime = latest?.runtime ?? null;
  const recentLabel = spanMs < 60_000 ? '本次采样' : '最近 1 分钟';
  const diagnosisLabel = diagnosisWindowMs === 300_000 ? '最近 5 分钟' : '本次采样（' + formatDuration(spanMs) + '）';

  const stats: Array<{ label: string; value: string; unit?: string; sub: string; tone?: 'warn' | 'crit' }> = [];
  if (latest) {
    stats.push({
      label: '堆内存使用',
      value: formatMiB(latest.heapUsed),
      sub: heapMaxBytes ? '上限 ' + formatMiB(heapMaxBytes) + ' · 占 ' + formatPercent(heapRatio) : '已提交 ' + formatMiB(latest.heapCommitted),
      tone: heapRatio != null && heapRatio >= 0.9 ? 'crit' : heapRatio != null && heapRatio >= 0.75 ? 'warn' : undefined
    });
    stats.push({
      label: 'GC 频率（' + recentLabel + '）',
      value: recentStats ? recentStats.gcFreqPerMin.toFixed(1) : '—',
      unit: '次/分',
      sub: recentStats
        ? '年轻代 ' + recentStats.youngFreqPerMin.toFixed(1) + ' · 老年代 ' + recentStats.oldFreqPerMin.toFixed(1)
        : '至少 2 个样本后计算'
    });
    stats.push({
      label: 'GC 平均停顿（' + recentLabel + '）',
      value: recentStats && recentStats.gcCount > 0 ? formatMs(recentStats.gcTimeMs / recentStats.gcCount) : '—',
      sub: recentStats
        ? '年轻代 ' + formatMs(recentStats.youngAvgMs) + ' · 老年代 ' + formatMs(recentStats.oldAvgMs)
        : '至少 2 个样本后计算'
    });
    stats.push({
      label: 'GC 时间占比',
      value: recentStats ? formatPercent(recentStats.gcTimeShare) : '—',
      sub: recentStats ? 'GC 总耗时 ' + formatMs(recentStats.gcTimeMs) + ' · ' + recentStats.gcCount + ' 次' : '至少 2 个样本后计算'
    });
    stats.push({
      label: '分配速率（' + recentLabel + '）',
      value: recentStats ? recentStats.allocationRateMBs.toFixed(1) : '—',
      unit: 'MiB/s',
      sub: recentStats ? '回收速率 ≈ ' + recentStats.reclaimedRateMBs.toFixed(1) + ' MiB/s' : '至少 2 个样本后计算'
    });
    stats.push({
      label: '线程数',
      value: String(latest.threadCount),
      sub: 'RUNNABLE ' + latest.runnableCount + ' · BLOCKED ' + (latest.threadStates.BLOCKED ?? 0)
    });
    stats.push({
      label: 'Metaspace',
      value: latestMeta ? formatMiB(latestMeta.used) : '—',
      sub: latestMeta ? (latestMeta.max != null ? '上限 ' + formatMiB(latestMeta.max) : '未设上限 · 已提交 ' + formatMiB(latestMeta.total)) : '未返回 Metaspace 池'
    });
  }

  return (
    <div className="app">
      <header className="topbar">
        <div className="brand">
          <div className="brand-mark"><Activity size={18} /></div>
          <div>
            <div className="brand-title">JVM Tuner</div>
            <div className="brand-sub">实时监控 · GC/堆诊断 · 调优建议</div>
          </div>
        </div>
        <div className="target">
          {connection ? (
            <>
              <span className="dot dot-ok" />
              <span className="target-name" title={connection.name}>{shortProcessName(connection.name, 30)}</span>
              <span className="mono target-meta">PID {connection.pid} · {connection.baseUrl} · Arthas {connection.arthasVersion}</span>
            </>
          ) : (
            <>
              <span className="dot" />
              <span className="target-name">未连接</span>
              <span className="target-meta">选择一个 Java 进程开始监控</span>
            </>
          )}
        </div>
        <div className="topbar-actions">
          {connection ? (
            <>
              <button type="button" className="btn btn-sm" onClick={() => setPaused((v) => !v)}>
                {paused ? <Play size={14} /> : <Pause size={14} />}
                {paused ? '继续采样' : '暂停采样'}
              </button>
              <button type="button" className="btn btn-sm" onClick={() => void handleExport()} disabled={!latest}>
                <Download size={14} /> 导出报告
              </button>
              <button type="button" className="btn btn-sm" onClick={disconnect}>断开</button>
            </>
          ) : null}
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => setTheme((value) => (value === 'light' ? 'dark' : 'light'))}
            title={theme === 'light' ? '切换到深色主题' : '切换到浅色主题'}
            aria-label={theme === 'light' ? '切换到深色主题' : '切换到浅色主题'}
          >
            {theme === 'light' ? <Moon size={14} /> : <Sun size={14} />}
            {theme === 'light' ? '深色' : '浅色'}
          </button>
          <div className="overlay-control">
            <button
              type="button"
              className={'btn btn-sm' + (overlayMenuOpen ? ' is-active' : '')}
              onClick={() => {
                const next = !overlayMenuOpen;
                setOverlayMenuOpen(next);
                if (next) void showOverlay();
              }}
              aria-expanded={overlayMenuOpen}
            >
              <LayoutPanelTop size={14} /> 悬浮窗
            </button>
            {overlayMenuOpen ? (
              <div className="overlay-menu" role="dialog" aria-label="悬浮窗展示设置">
                <div className="overlay-menu-title">悬浮窗展示内容</div>
                <div className="overlay-checks">
                  {OVERLAY_SECTION_DEFS.map((section) => (
                    <label key={section.key} className="overlay-check">
                      <input
                        type="checkbox"
                        checked={overlaySections.includes(section.key)}
                        onChange={() => toggleOverlaySection(section.key)}
                      />
                      <span>{section.label}</span>
                    </label>
                  ))}
                </div>
                <div className="overlay-layout">
                  <div className="overlay-layout-label">展示方式</div>
                  <div className="overlay-layout-toggle" role="group" aria-label="悬浮窗展示方式">
                    <button
                      type="button"
                      className={overlayLayout === 'merged' ? 'is-active' : ''}
                      onClick={() => changeOverlayLayout('merged')}
                    >
                      合并展示
                    </button>
                    <button
                      type="button"
                      className={overlayLayout === 'separate' ? 'is-active' : ''}
                      onClick={() => changeOverlayLayout('separate')}
                    >
                      独立悬浮窗
                    </button>
                  </div>
                  <div className="overlay-layout-hint">
                    {overlayLayout === 'separate'
                      ? '每个勾选区域各自一个独立悬浮窗，可分别拖动、缩放、关闭'
                      : '所有勾选区域在同一个悬浮窗内从上到下排列'}
                  </div>
                </div>
                <label className="overlay-check overlay-check-through">
                  <input
                    type="checkbox"
                    checked={overlayClickThrough}
                    onChange={(e) => void applyOverlayClickThrough(e.target.checked)}
                  />
                  <span>鼠标穿透（不拦截游戏点击）</span>
                </label>
                <div className="overlay-menu-actions">
                  <button type="button" className="btn btn-sm" onClick={() => void showOverlay()}>置顶显示</button>
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => {
                      void closeOverlay();
                      setOverlayMenuOpen(false);
                    }}
                  >
                    关闭悬浮窗
                  </button>
                </div>
                <div className="overlay-menu-hint">透明背景 · 始终置顶 · 任意位置按住拖动 · 边缘拖动缩放</div>
              </div>
            ) : null}
          </div>
          <button type="button" className="btn btn-sm" onClick={() => setSettingsOpen(true)}>
            <Settings size={14} /> AI 设置
          </button>
          <button type="button" className="btn btn-primary btn-sm" onClick={openPicker}>
            <Cpu size={14} /> {connection ? '切换 JVM' : '选择 JVM'}
          </button>
        </div>
      </header>

      <main className="content">
        {!connection ? (
          <section className="hero">
            <div className="hero-card">
              <div className="eyebrow">JVM TUNING WORKBENCH</div>
              <h1>持续监控 JVM，自动提炼调优线索</h1>
              <p>
                选择本机一个 Java 进程，JVM Tuner 会通过 Arthas HTTP API 每秒采集一个结构化样本
                （Eden / Survivor / Old / Metaspace、GC 类型、频率与耗时、线程、运行时），
                在本地聚合出关键指标并用规则引擎给出带证据的 JVM 参数建议。
              </p>
              <ul className="hero-points">
                <li><CheckCircle2 size={15} /> 不保存原始日志：每秒 1 个结构化样本，只保留最近 30 分钟环形缓冲</li>
                <li><CheckCircle2 size={15} /> 只把几 KB 的「分析摘要」发给 AI（OpenAI 兼容接口可自定义），其余全部本地计算</li>
                <li><CheckCircle2 size={15} /> 没配置 AI 也能用：本地规则引擎直接给出调优建议并可导出报告</li>
              </ul>
              <button type="button" className="btn btn-primary" onClick={openPicker}>
                <Cpu size={16} /> 选择 JVM 进程
              </button>
            </div>
          </section>
        ) : (
          <>
            <div className="statusbar">
              <div className="status-left">
                <span className={'status-pill' + (paused ? ' is-paused' : '') + (samplingError ? ' is-error' : '')}>
                  {samplingError ? <AlertTriangle size={13} /> : paused ? <Pause size={13} /> : <span className="pulse" />}
                  {samplingError ? '采样异常（重试中）' : paused ? '已暂停' : '采样中 · 1 样本/秒'}
                </span>
                <span className="muted">已采集 {samples.length} 个样本（{formatDuration(spanMs)}）</span>
              </div>
              {samplingError ? <div className="status-error" role="alert">{samplingError}</div> : null}
            </div>

            {!latest ? (
              <div className="panel waiting">
                <RefreshCw size={16} className="spin" />
                <span>已连接 {connection.baseUrl}，等待第一个 dashboard 样本…</span>
              </div>
            ) : (
              <>
                <section className="stat-grid">
                  {stats.map((s) => (
                    <div key={s.label} className={'stat-card' + (s.tone ? ' tone-' + s.tone : '')}>
                      <div className="stat-label">{s.label}</div>
                      <div className="stat-value">
                        {s.value}
                        {s.unit ? <span className="stat-unit">{s.unit}</span> : null}
                      </div>
                      <div className="stat-sub">{s.sub}</div>
                    </div>
                  ))}
                </section>

                <section className="chart-row">
                  <div className="panel chart-panel">
                    <div className="panel-head">
                      <h3>堆内存趋势（MiB）</h3>
                      <span className="muted">最近 5 分钟{heapMaxBytes != null ? ' · 最大堆 ' + formatMiB(heapMaxBytes) : ''}</span>
                    </div>
                    <TimeChart
                      timestamps={poolSeries.timestamps}
                      series={heapChartSeries}
                      markers={gcMarkers}
                      height={220}
                      formatValue={formatChartMiB}
                    />
                  </div>
                </section>

                <section className="pair-grid">
                  <PoolsPanel title="堆内存池" pools={latest.heapPools} />
                  <div className="panel chart-panel">
                    <div className="panel-head">
                      <h3>分代 / Metaspace（MiB）</h3>
                      <span className="muted">老年代 · Eden · Metaspace</span>
                    </div>
                    <TimeChart
                      timestamps={poolSeries.timestamps}
                      series={poolChartSeries}
                      height={180}
                      formatValue={formatChartMiB}
                    />
                  </div>
                </section>

                <section className="pair-grid">
                  <PoolsPanel title="非堆内存池" pools={latest.nonheapPools} />
                  <div className="panel chart-panel">
                    <div className="panel-head">
                      <h3>GC 频率（次/分钟）</h3>
                      <span className="muted">滚动 60 秒窗口</span>
                    </div>
                    <TimeChart
                      timestamps={gcRates.timestamps}
                      series={gcChartSeries}
                      height={180}
                      formatValue={formatChartRate}
                    />
                  </div>
                </section>

                <section className="bottom-grid">
                  <div className="panel diagnosis">
                    <div className="panel-head">
                      <h3>调优诊断 <span className="muted">（{diagnosisLabel}）</span></h3>
                      <span className="muted">本地规则引擎 · {recommendations.length} 条</span>
                    </div>
                    {recommendations.length === 0 ? (
                      <div className="dim">正在积累样本… 至少 15 秒后给出诊断结论。</div>
                    ) : (
                      recommendations.map((rec) => <RecommendationCard key={rec.id} rec={rec} onCopy={copyText} />)
                    )}
                  </div>

                  <div className="panel ai-panel">
                    <div className="panel-head">
                      <h3>AI 分析</h3>
                      {aiConfigured ? (
                        <span className="muted mono">{aiHost} · {aiConfig.model} · {aiConfig.protocol === 'anthropic' ? 'Anthropic Messages' : 'OpenAI 兼容'}</span>
                      ) : (
                        <span className="muted">未配置</span>
                      )}
                    </div>
                    {!aiConfigured ? (
                      <>
                        <p className="ai-hint">
                          配置一个 OpenAI 兼容或 Anthropic Messages 接口后，可把本地压缩后的分析摘要（几 KB，而非原始日志）交给 AI 生成调优建议。
                          未配置时，左侧的本地规则诊断仍可正常使用。
                        </p>
                        <div className="ai-toolbar">
                          <button type="button" className="btn btn-sm" onClick={() => setSettingsOpen(true)}>
                            <Settings size={14} /> 配置 AI 接口
                          </button>
                          <button type="button" className="btn btn-sm" onClick={openDigest}>
                            查看分析摘要
                          </button>
                        </div>
                      </>
                    ) : (
                      <>
                        <div className="ai-extra">
                          <div className="ai-extra-head">
                            <span className="ai-extra-title">附加提示词（可选，随分析摘要一起发给 AI）</span>
                          </div>
                          <textarea
                            className="ai-extra-input"
                            rows={2}
                            value={extraPrompt}
                            onChange={(e) => setExtraPrompt(e.target.value)}
                            placeholder="例如：不改动堆大小；不要更换 GC 收集器类型；只给可热更新的参数…"
                            aria-label="AI 附加提示词"
                          />
                          <div className="ai-extra-chips">
                            {AI_EXTRA_PRESETS.map((phrase) => (
                              <button
                                key={phrase}
                                type="button"
                                className={'chip' + (extraPrompt.includes(phrase) ? ' is-active' : '')}
                                onClick={() => toggleExtraPhrase(phrase)}
                              >
                                {phrase}
                              </button>
                            ))}
                          </div>
                        </div>
                        <div className="ai-toolbar">
                          <button type="button" className="btn btn-primary btn-sm" onClick={() => void runAi()} disabled={aiState.status === 'loading'}>
                            {aiState.status === 'loading' ? <RefreshCw size={14} className="spin" /> : <Sparkles size={14} />}
                            {aiState.status === 'loading' ? 'AI 分析中…' : 'AI 分析'}
                          </button>
                          <button type="button" className="btn btn-sm" onClick={openDigest}>
                            查看分析摘要
                          </button>
                        </div>
                        {aiState.status === 'error' ? (
                          <div className="alert alert-error" role="alert">AI 调用失败：{aiState.error}</div>
                        ) : null}
                        {aiState.status === 'done' && aiState.advice ? (
                          <div className="ai-result">
                            {aiState.advice.summary ? <p className="ai-summary">{aiState.advice.summary}</p> : null}
                            {aiState.advice.findings.map((f, i) => (
                              <AdviceCard key={i} finding={f} onCopy={copyText} />
                            ))}
                            {aiState.advice.nextSteps.length > 0 ? (
                              <div className="ai-next">
                                <h4>后续步骤</h4>
                                <ul>
                                  {aiState.advice.nextSteps.map((step, i) => <li key={i}>{step}</li>)}
                                </ul>
                              </div>
                            ) : null}
                            <div className="ai-meta muted">
                              模型 {aiState.model ?? aiConfig.model}
                              {aiState.promptTokens != null ? ' · tokens ' + aiState.promptTokens + ' → ' + (aiState.completionTokens ?? '?') : ''}
                              {aiState.contextTurns != null
                                ? aiState.contextUsed
                                  ? ' · 会话上下文复用（第 ' + aiState.contextTurns + ' 轮）'
                                  : ' · 新建会话上下文'
                                : ''}
                            </div>
                          </div>
                        ) : null}
                        {aiState.status === 'done' && !aiState.advice && aiState.raw ? (
                          <div className="ai-raw">
                            <div className="muted">AI 返回非结构化内容（以下为原文）：</div>
                            <pre>{aiState.raw}</pre>
                            <button type="button" className="btn btn-sm" onClick={() => copyText(aiState.raw ?? '')}>复制原文</button>
                          </div>
                        ) : null}
                      </>
                    )}
                  </div>
                </section>

                <section className="panel jvm-panel">
                  <div className="panel-head">
                    <h3>JVM 参数</h3>
                    <span className="muted">来自 jvm 命令 · 每 5 分钟刷新</span>
                  </div>
                  <div className="jvm-meta">
                    <div className="runtime-item">
                      <span className="runtime-key">Java</span>
                      <span className="mono">{runtime?.javaVersion ?? '未知'}</span>
                    </div>
                    <div className="runtime-item">
                      <span className="runtime-key">系统</span>
                      <span>{[runtime?.osName, runtime?.osVersion].filter(Boolean).join(' ') || '—'} · {runtime?.processors ?? '—'} 核</span>
                    </div>
                    <div className="runtime-item">
                      <span className="runtime-key">运行时长</span>
                      <span>{formatDuration(runtime?.uptime ?? null)}</span>
                    </div>
                    <div className="runtime-item">
                      <span className="runtime-key">GC 收集器</span>
                      <span>{uniqueCollectorNames([...(latest.gc.map((g) => g.name)), ...(jvmInfo?.collectors ?? [])]).join(' / ') || '—'}</span>
                    </div>
                  </div>
                  <div className="jvm-args-row">
                    <span className="runtime-key">启动参数</span>
                    {jvmInfo && jvmInfo.inputArguments.length > 0 ? (
                      <span className="args-list">
                        {jvmInfo.inputArguments.map((arg, i) => (
                          <code key={i} className="arg-chip mono">{arg}</code>
                        ))}
                      </span>
                    ) : (
                      <span className="muted">未获取到显式启动参数</span>
                    )}
                  </div>
                </section>
              </>
            )}
          </>
        )}
      </main>

      <JvmPicker
        open={pickerOpen}
        onClose={() => setPickerOpen(false)}
        processes={processes}
        javaHome={javaHome}
        loading={loadingList}
        error={pickError}
        busyPid={busyPid}
        onRefresh={() => void refreshProcesses()}
        onSelect={(proc) => void selectProcess(proc)}
        connectedPid={connection?.pid ?? null}
      />

      <AiSettings open={settingsOpen} config={aiConfig} onClose={() => setSettingsOpen(false)} onSave={handleSaveAiConfig} />

      {digestOpen ? (
        <div className="modal-overlay" role="dialog" aria-modal="true" aria-label="分析摘要">
          <div className="modal-card digest-card">
            <div className="modal-head">
              <div>
                <div className="eyebrow">COMPRESSED DIGEST · SENT TO AI</div>
                <h2>分析摘要（{digestText.length} 字符 ≈ {(new Blob([digestText]).size / 1024).toFixed(1)} KB）</h2>
                <p className="modal-sub">这是分析摘要主体：聚合指标 + 规则结论 + 少量代表性样本，不包含原始日志。若填写了「附加提示词」，会作为「用户附加约束」附在前面一并发送。</p>
              </div>
              <button type="button" className="btn btn-ghost" onClick={() => setDigestOpen(false)}>关闭</button>
            </div>
            <pre className="digest-pre">{digestText}</pre>
            <div className="modal-foot modal-foot-actions">
              <div className="spacer" />
              <button type="button" className="btn" onClick={() => copyText(digestText)}>复制摘要</button>
              <button type="button" className="btn btn-primary" onClick={() => setDigestOpen(false)}>关闭</button>
            </div>
          </div>
        </div>
      ) : null}

      {toast ? <div className="toast" role="status">{toast}</div> : null}
    </div>
  );
}
