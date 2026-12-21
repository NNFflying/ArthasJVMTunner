import { invoke } from '@tauri-apps/api/core';

export interface JavaProcess {
  pid: number;
  name: string;
  main: string;
  args: string;
  kind: string;
}

export interface JavaProcessList {
  javaHome: string | null;
  processes: JavaProcess[];
}

export interface AttachResult {
  pid: number;
  baseUrl: string;
  httpPort: number;
  telnetPort: number | null;
  version: string;
  reused: boolean;
  launcherPid: number | null;
}

export interface ArthasHttpResponse {
  status: number;
  body: string;
}

export interface ArthasEvent {
  type?: string;
  [key: string]: unknown;
}

export interface ArthasEnvelope {
  state?: string;
  body?: {
    results?: ArthasEvent[];
    timeExpired?: boolean;
    jobStatus?: string;
  };
  [key: string]: unknown;
}

export type AiProtocol = 'openai' | 'anthropic';

export interface AiConfig {
  protocol: AiProtocol;
  baseUrl: string;
  apiKey: string;
  model: string;
  /** Anthropic only: send thinking: {type:"disabled"} when the gateway supports it. */
  disableThinking?: boolean;
}

export interface AiChatRequest {
  protocol: AiProtocol;
  baseUrl: string;
  apiKey: string;
  model: string;
  systemPrompt: string;
  userPrompt: string;
  /** JVM PID: isolates the in-launch AI conversation context per JVM process. */
  contextPid?: number;
  processName?: string;
  /** Compact incremental digest used when the backend already holds a session for this PID. */
  deltaPrompt?: string;
  disableThinking?: boolean;
  temperature?: number;
  maxTokens?: number;
  timeoutMs?: number;
}

export interface AiChatResponse {
  content: string;
  model: string | null;
  promptTokens: number | null;
  completionTokens: number | null;
  contextUsed?: boolean;
  contextTurns?: number;
}

export function isTauriRuntime(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

export function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === 'string') return err;
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}

export async function listJavaProcesses(): Promise<JavaProcessList> {
  return invoke<JavaProcessList>('list_java_processes');
}

export async function attachJvm(pid: number): Promise<AttachResult> {
  return invoke<AttachResult>('attach_jvm', { pid });
}

export async function detachJvm(): Promise<void> {
  return invoke<void>('detach_jvm');
}

export async function arthasPostRaw(baseUrl: string, body: unknown, timeoutMs = 8000): Promise<ArthasHttpResponse> {
  return invoke<ArthasHttpResponse>('arthas_post', { baseUrl, body, timeoutMs });
}

export async function arthasExec(
  baseUrl: string,
  command: string,
  execTimeoutMs = 6000
): Promise<{ state: string | null; results: ArthasEvent[]; elapsedMs: number }> {
  const started = Date.now();
  const response = await arthasPostRaw(
    baseUrl,
    { action: 'exec', command, execTimeout: String(execTimeoutMs) },
    execTimeoutMs + 4000
  );
  if (response.status < 200 || response.status >= 300) {
    throw new Error('Arthas HTTP ' + response.status + '：' + response.body.slice(0, 160));
  }
  let json: ArthasEnvelope;
  try {
    json = JSON.parse(response.body) as ArthasEnvelope;
  } catch {
    throw new Error('Arthas 返回非 JSON 响应（HTTP ' + response.status + '）');
  }
  const results = Array.isArray(json.body?.results) ? json.body!.results! : [];
  return {
    state: typeof json.state === 'string' ? json.state : null,
    results,
    elapsedMs: Date.now() - started
  };
}

export async function aiChat(req: AiChatRequest): Promise<AiChatResponse> {
  return invoke<AiChatResponse>('ai_chat', { req });
}

export async function saveReport(filename: string, content: string): Promise<string> {
  return invoke<string>('save_report', { filename, content });
}
