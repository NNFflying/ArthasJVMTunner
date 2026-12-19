import type { JavaProcess } from '../lib/arthas';

interface JvmPickerProps {
  open: boolean;
  onClose: () => void;
  processes: JavaProcess[];
  javaHome: string | null;
  loading: boolean;
  error: string | null;
  busyPid: number | null;
  onRefresh: () => void;
  onSelect: (proc: JavaProcess) => void;
  connectedPid: number | null;
}

function kindLabel(kind: string): string {
  if (kind === 'jar') return 'JAR';
  if (kind === 'class') return 'MAIN';
  return 'JVM';
}

export default function JvmPicker({
  open,
  onClose,
  processes,
  javaHome,
  loading,
  error,
  busyPid,
  onRefresh,
  onSelect,
  connectedPid
}: JvmPickerProps) {
  if (!open) return null;
  return (
    <div className="modal-overlay" role="dialog" aria-modal="true" aria-label="选择正在运行的 Java 进程">
      <div className="modal-card picker-card">
        <div className="modal-head">
          <div>
            <div className="eyebrow">TARGET · JVM SELECTOR</div>
            <h2>选择正在运行的 Java 进程</h2>
            <p className="modal-sub">
              选择目标进程后会自动附加 Arthas、开启本地 HTTP 端口并开始结构化采样（1 样本/秒）。
              只采集指标与聚合摘要，不保存原始日志。
            </p>
          </div>
          <button type="button" className="btn btn-ghost" onClick={onClose} aria-label="关闭 JVM 选择器">
            关闭
          </button>
        </div>

        {error ? <div className="alert alert-error" role="alert">{error}</div> : null}

        <div className="picker-toolbar">
          <span className="picker-count">发现 {processes.length} 个 Java 进程</span>
          {javaHome ? <span className="picker-jdk mono" title={javaHome}>JDK · {javaHome}</span> : null}
          <button type="button" className="btn btn-sm" onClick={onRefresh} disabled={loading || busyPid != null}>
            {loading ? '刷新中…' : '刷新列表'}
          </button>
        </div>

        <div className="picker-list">
          {loading && processes.length === 0 ? <div className="picker-empty">正在扫描 Java 进程…</div> : null}
          {!loading && processes.length === 0 && !error ? <div className="picker-empty">没有发现正在运行的 Java 进程。</div> : null}
          {processes.map((proc) => {
            const isConnected = connectedPid === proc.pid;
            const isBusy = busyPid === proc.pid;
            const detail = proc.args ? proc.main + ' ' + proc.args : proc.main;
            return (
              <div key={proc.pid} className={'picker-row' + (isConnected ? ' is-current' : '')}>
                <div className="picker-row-main">
                  <div className="picker-row-title">
                    <span className="picker-name" title={proc.name}>{proc.name}</span>
                    <span className="picker-pid mono">PID {proc.pid}</span>
                    <span className="picker-kind">{kindLabel(proc.kind)}</span>
                    {isConnected ? <span className="tag tag-ok">当前连接</span> : null}
                  </div>
                  <div className="picker-detail mono" title={detail}>{detail}</div>
                </div>
                <button
                  type="button"
                  className={'btn ' + (isConnected ? 'btn-sm' : 'btn-primary btn-sm')}
                  disabled={busyPid != null || isConnected}
                  onClick={() => onSelect(proc)}
                >
                  {isBusy ? '附加中…' : isConnected ? '已连接' : '监控此进程'}
                </button>
              </div>
            );
          })}
        </div>

        <div className="modal-foot">
          列表来自本机 <span className="mono">jps -lm</span>，已过滤 Jps 与 arthas-boot 自身；切换目标时只停止由本应用启动的旧附加实例。
        </div>
      </div>
    </div>
  );
}
