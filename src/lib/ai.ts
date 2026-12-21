import type { AiConfig } from './arthas';

export const AI_CONFIG_KEY = 'jvm-tuner-ai-config';

export interface AiFinding {
  severity: 'critical' | 'warn' | 'info';
  title: string;
  evidence: string;
  suggestion: string;
  flags: string[];
  confidence: 'high' | 'medium' | 'low';
}

export interface AiAdvice {
  summary: string;
  findings: AiFinding[];
  nextSteps: string[];
}

export function loadAiConfig(): AiConfig {
  try {
    const raw = window.localStorage.getItem(AI_CONFIG_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<AiConfig>;
      return {
        protocol: parsed.protocol === 'anthropic' ? 'anthropic' : 'openai',
        baseUrl: typeof parsed.baseUrl === 'string' ? parsed.baseUrl : '',
        apiKey: typeof parsed.apiKey === 'string' ? parsed.apiKey : '',
        model: typeof parsed.model === 'string' ? parsed.model : '',
        disableThinking: parsed.disableThinking === true
      };
    }
  } catch {
    // ignore storage failures
  }
  return { protocol: 'openai', baseUrl: '', apiKey: '', model: '', disableThinking: false };
}

export function saveAiConfig(config: AiConfig): void {
  try {
    window.localStorage.setItem(AI_CONFIG_KEY, JSON.stringify(config));
  } catch {
    // ignore storage failures
  }
}

export function isAiConfigured(config: AiConfig): boolean {
  return config.baseUrl.trim() !== '' && config.model.trim() !== '';
}

export const AI_EXTRA_PROMPT_KEY = 'jvm-tuner-ai-extra-prompt';

/** Quick constraint phrases the user can toggle into the extra prompt. */
export const AI_EXTRA_PRESETS = [
  '不改动堆大小（-Xms/-Xmx）',
  '不要更换 GC 收集器类型',
  '保守调整：只做小步、低风险的参数变更',
  '只给 JVM 启动参数，不建议修改业务代码'
];

export function loadExtraPrompt(): string {
  try {
    return window.localStorage.getItem(AI_EXTRA_PROMPT_KEY) ?? '';
  } catch {
    return '';
  }
}

export function saveExtraPrompt(text: string): void {
  try {
    window.localStorage.setItem(AI_EXTRA_PROMPT_KEY, text);
  } catch {
    // ignore storage failures
  }
}

export const AI_SYSTEM_PROMPT = [
  '你是一名资深的 JVM 性能调优专家，擅长通过 GC 频率、停顿、堆与内存池使用率给出保守、可验证的 JVM 参数建议。',
  '你会收到一份由监控软件压缩后的「JVM 调优分析包」，其中包含运行时信息、当前 JVM 参数、按时间窗口聚合的关键指标、本地规则引擎的初步结论、每分钟趋势与少量代表性样本。',
  '请严格基于分析包中的数据作答，不要编造未提供的指标。如果数据不足以得出结论，请明确说明并给出继续观测的建议。',
  '只推荐 JVM 启动参数（如 -Xmx/-Xms/-Xmn/-XX:... 或 GC 收集器选择），不要建议修改业务代码；建议要能解释依据。',
  '输出必须是严格的 JSON（不要 markdown 代码块），结构如下：',
  '{"summary":"2-4 句话的总体判断","findings":[{"severity":"critical|warn|info","title":"简短标题","evidence":"引用的关键数据","suggestion":"具体建议","flags":["-Xmx4g"],"confidence":"high|medium|low"}],"nextSteps":["后续观测或验证步骤"]}',
  'flags 数组里每项是一个独立的 JVM 参数（例如 "-Xmx4g"），不要带引号或解释文字。按严重程度排序，最多 6 条 findings。',
  '如果用户在分析包前附加了「用户附加约束」（例如不改动堆大小、不要更换 GC 收集器、保守调整等），必须严格遵守：违反约束的参数不得出现在 flags 或 suggestion 中；若某条建议被约束禁止，请改为符合约束的建议，或在 summary 中说明受约束限制。'
].join('\n');

function appendExtraConstraints(parts: string[], extraPrompt: string): void {
  const extra = extraPrompt.trim().slice(0, 2000);
  if (!extra) return;
  parts.push('');
  parts.push('## 用户附加约束（必须严格遵守）');
  parts.push(extra);
  parts.push('任何 flags 或 suggestion 都不得违反上述约束；若某条建议被约束禁止，请改为符合约束的建议，或在 summary 中说明受约束限制。');
}

export function buildAiUserPrompt(digestMarkdown: string, extraPrompt = ''): string {
  const parts: string[] = ['请分析下面的 JVM 调优分析包，并按要求输出 JSON。'];
  appendExtraConstraints(parts, extraPrompt);
  parts.push('');
  parts.push('## 分析包');
  parts.push(digestMarkdown);
  return parts.join('\n');
}

/**
 * Prompt for follow-up analyses in the same JVM conversation: the backend prepends the
 * previous assistant answer, so only the incremental digest needs to be sent.
 */
export function buildAiDeltaUserPrompt(deltaDigestMarkdown: string, extraPrompt = ''): string {
  const parts: string[] = [
    '请继续同一 JVM 进程的调优分析会话：基于上一轮会话结论，结合下面的增量分析包更新判断，并按要求输出同样的 JSON。若关键指标和风险没有变化，请保持结论稳定并精简输出，只说明变化点。'
  ];
  appendExtraConstraints(parts, extraPrompt);
  parts.push('');
  parts.push('## 增量分析包');
  parts.push(deltaDigestMarkdown);
  return parts.join('\n');
}

function normalizeSeverity(value: unknown): 'critical' | 'warn' | 'info' {
  const s = String(value ?? '').toLowerCase();
  if (s === 'critical' || s === 'high' || s === '严重') return 'critical';
  if (s === 'warn' || s === 'warning' || s === 'medium' || s === '警告') return 'warn';
  return 'info';
}

function normalizeConfidence(value: unknown): 'high' | 'medium' | 'low' {
  const s = String(value ?? '').toLowerCase();
  if (s === 'high' || s === '高') return 'high';
  if (s === 'low' || s === '低') return 'low';
  return 'medium';
}

/** Parse the AI response into structured advice. Returns null when it is not the expected JSON. */
export function parseAiAdvice(content: string): AiAdvice | null {
  let text = content.trim();
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) text = fence[1].trim();
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  const candidate = text.slice(start, end + 1);
  let parsed: unknown;
  try {
    parsed = JSON.parse(candidate);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  const obj = parsed as Record<string, unknown>;
  if (!Array.isArray(obj.findings)) return null;
  const findings: AiFinding[] = [];
  for (const raw of obj.findings as unknown[]) {
    if (!raw || typeof raw !== 'object') continue;
    const f = raw as Record<string, unknown>;
    const flags = Array.isArray(f.flags) ? f.flags.map((v) => String(v)).filter((v) => v.trim() !== '') : [];
    findings.push({
      severity: normalizeSeverity(f.severity),
      title: String(f.title ?? 'AI 建议'),
      evidence: String(f.evidence ?? ''),
      suggestion: String(f.suggestion ?? ''),
      flags,
      confidence: normalizeConfidence(f.confidence)
    });
  }
  const nextSteps = Array.isArray(obj.nextSteps) ? obj.nextSteps.map((v) => String(v)) : [];
  return {
    summary: String(obj.summary ?? ''),
    findings,
    nextSteps
  };
}
