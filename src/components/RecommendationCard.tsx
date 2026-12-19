import type { Recommendation, Severity } from '../lib/rules';
import type { AiFinding } from '../lib/ai';

const SEVERITY_LABEL: Record<Severity, string> = {
  critical: '严重',
  warn: '警告',
  info: '提示',
  ok: '健康'
};

interface RecommendationCardProps {
  rec: Recommendation;
  onCopy: (text: string) => void;
}

export function RecommendationCard({ rec, onCopy }: RecommendationCardProps) {
  return (
    <article className={'rec-card sev-' + rec.severity}>
      <div className="rec-head">
        <span className={'sev-badge sev-' + rec.severity}>{SEVERITY_LABEL[rec.severity]}</span>
        <h3>{rec.title}</h3>
        <span className="confidence">置信度 {rec.confidence}</span>
      </div>
      <p className="rec-finding">{rec.finding}</p>
      {rec.evidence.length > 0 ? (
        <ul className="rec-evidence">
          {rec.evidence.map((item, idx) => (
            <li key={idx}>{item}</li>
          ))}
        </ul>
      ) : null}
      {rec.suggestion ? (
        <div className="rec-suggestion">
          <div className="rec-suggestion-label">建议参数</div>
          <div className="rec-suggestion-body">
            <code className="mono">{rec.suggestion}</code>
            {rec.flags.length > 0 ? (
              <button type="button" className="btn btn-sm" onClick={() => onCopy(rec.flags.join(' '))}>
                复制参数
              </button>
            ) : null}
          </div>
        </div>
      ) : null}
      <p className="rec-rationale">{rec.rationale}</p>
    </article>
  );
}

interface AdviceCardProps {
  finding: AiFinding;
  onCopy: (text: string) => void;
}

export function AdviceCard({ finding, onCopy }: AdviceCardProps) {
  return (
    <article className={'rec-card sev-' + finding.severity}>
      <div className="rec-head">
        <span className={'sev-badge sev-' + finding.severity}>{SEVERITY_LABEL[finding.severity]}</span>
        <h3>{finding.title}</h3>
        <span className="confidence">置信度 {finding.confidence}</span>
      </div>
      {finding.evidence ? <p className="rec-finding">{finding.evidence}</p> : null}
      {finding.suggestion ? <p className="rec-rationale">{finding.suggestion}</p> : null}
      {finding.flags.length > 0 ? (
        <div className="rec-suggestion">
          <div className="rec-suggestion-label">AI 建议参数</div>
          <div className="rec-suggestion-body">
            <code className="mono">{finding.flags.join(' ')}</code>
            <button type="button" className="btn btn-sm" onClick={() => onCopy(finding.flags.join(' '))}>
              复制参数
            </button>
          </div>
        </div>
      ) : null}
    </article>
  );
}
