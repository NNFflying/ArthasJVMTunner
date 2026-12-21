import { useEffect, useState } from 'react';
import type { AiConfig, AiProtocol } from '../lib/arthas';

interface AiSettingsProps {
  open: boolean;
  config: AiConfig;
  onClose: () => void;
  onSave: (config: AiConfig) => void;
}

export default function AiSettings({ open, config, onClose, onSave }: AiSettingsProps) {
  const [protocol, setProtocol] = useState<AiProtocol>(config.protocol);
  const [baseUrl, setBaseUrl] = useState(config.baseUrl);
  const [apiKey, setApiKey] = useState(config.apiKey);
  const [model, setModel] = useState(config.model);
  const [disableThinking, setDisableThinking] = useState(config.disableThinking === true);

  useEffect(() => {
    if (open) {
      setProtocol(config.protocol);
      setBaseUrl(config.baseUrl);
      setApiKey(config.apiKey);
      setModel(config.model);
      setDisableThinking(config.disableThinking === true);
    }
  }, [open, config]);

  if (!open) return null;

  const isAnthropic = protocol === 'anthropic';

  return (
    <div className="modal-overlay" role="dialog" aria-modal="true" aria-label="AI 设置">
      <div className="modal-card settings-card">
        <div className="modal-head">
          <div>
            <div className="eyebrow">AI ADVISOR · OPENAI COMPATIBLE / ANTHROPIC MESSAGES</div>
            <h2>AI 接口设置</h2>
            <p className="modal-sub">
              选择接口协议：OpenAI 兼容（<span className="mono">/chat/completions</span>）或 Anthropic Messages（<span className="mono">/v1/messages</span>）。发送给 AI 的是本地压缩后的分析摘要（几 KB），不是原始日志。
            </p>
          </div>
          <button type="button" className="btn btn-ghost" onClick={onClose}>关闭</button>
        </div>

        <div className="form">
          <div className="field">
            <span>API 协议</span>
            <div className="protocol-options" role="radiogroup" aria-label="API 协议">
              <button
                type="button"
                role="radio"
                aria-checked={protocol === 'openai'}
                className={'protocol-option' + (protocol === 'openai' ? ' is-active' : '')}
                onClick={() => setProtocol('openai')}
              >
                <strong>OpenAI 兼容</strong>
                <small>POST /chat/completions · Authorization: Bearer</small>
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={protocol === 'anthropic'}
                className={'protocol-option' + (protocol === 'anthropic' ? ' is-active' : '')}
                onClick={() => setProtocol('anthropic')}
              >
                <strong>Anthropic Messages</strong>
                <small>POST /v1/messages · x-api-key + anthropic-version</small>
              </button>
            </div>
            <small>
              {isAnthropic
                ? 'Anthropic Messages 协议：使用 x-api-key 认证、anthropic-version: 2023-06-01，system 为顶层字段，max_tokens 必填。支持官方 api.anthropic.com 及兼容该协议的网关/代理。'
                : 'OpenAI 兼容协议：使用 Authorization: Bearer 认证，system/user 以 messages 数组发送。支持 OpenAI、DeepSeek、通义等兼容接口及本地 Ollama。'}
            </small>
          </div>

          <label className="field">
            <span>API 地址（Base URL）</span>
            <input
              type="text"
              value={baseUrl}
              onChange={(e) => setBaseUrl(e.target.value)}
              placeholder={isAnthropic ? 'https://api.anthropic.com  或  https://your-proxy/v1' : 'https://api.openai.com/v1  或  https://api.deepseek.com'}
              spellCheck={false}
              autoComplete="off"
            />
            <small>
              {isAnthropic
                ? '可填 Base URL（自动补 /v1/messages）、带 /v1 的地址或完整 messages endpoint。'
                : '支持 http(s) 地址；可填 Base URL（自动补 /chat/completions）或完整 endpoint。本地 Ollama 可填 http://127.0.0.1:11434/v1。'}
            </small>
          </label>
          <label className="field">
            <span>API Key</span>
            <input
              type="password"
              value={apiKey}
              onChange={(e) => setApiKey(e.target.value)}
              placeholder={isAnthropic ? 'sk-ant-…（本地无鉴权服务可留空）' : 'sk-…（本地无鉴权服务可留空）'}
              spellCheck={false}
              autoComplete="off"
            />
            <small>
              {isAnthropic
                ? '通过请求头 x-api-key 发送。仅保存在本机 localStorage，仅由 Rust 后端发往你填写的地址。'
                : '通过请求头 Authorization: Bearer 发送。仅保存在本机 localStorage，仅由 Rust 后端发往你填写的地址。'}
            </small>
          </label>
          <label className="field">
            <span>模型名</span>
            <input
              type="text"
              value={model}
              onChange={(e) => setModel(e.target.value)}
              placeholder={isAnthropic ? '例如 claude-sonnet-4-5 / claude-3-5-haiku-latest' : '例如 gpt-4o-mini / deepseek-chat / qwen2.5:14b'}
              spellCheck={false}
              autoComplete="off"
            />
          </label>
          {isAnthropic ? (
            <label className="field">
              <span>深度思考</span>
              <span className="ai-check-row">
                <input
                  type="checkbox"
                  checked={disableThinking}
                  onChange={(e) => setDisableThinking(e.target.checked)}
                />
                <span>关闭深度思考（请求中附带 thinking: {'{"type":"disabled"}'}）</span>
              </span>
              <small>
                适合推理模型把输出额度全部花在 thinking 上导致没有正式回答的情况。若网关不支持该字段会自动回退；不勾选时，遇到仅返回 thinking 且 max_tokens 耗尽也会自动提高额度重试。
              </small>
            </label>
          ) : null}
        </div>

        <div className="modal-foot modal-foot-actions">
          <button
            type="button"
            className="btn"
            onClick={() => {
              setBaseUrl('');
              setApiKey('');
              setModel('');
            }}
          >
            清空
          </button>
          <div className="spacer" />
          <button type="button" className="btn" onClick={onClose}>取消</button>
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => onSave({ protocol, baseUrl: baseUrl.trim(), apiKey: apiKey.trim(), model: model.trim(), disableThinking })}
          >
            保存
          </button>
        </div>
      </div>
    </div>
  );
}
