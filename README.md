# JVM Tuner

> 面向 JVM 调优的实时监控与诊断桌面工具：持续采集结构化指标 → 本地聚合 → 规则引擎给出带证据的 JVM 参数建议 → 可选接入你自己的 OpenAI 兼容 AI 接口。

## 为什么不是「日志分析」

传统做法是把 GC / Arthas 文本日志全量保存再筛选，日志量大且难以提炼关键信息。JVM Tuner 换了一种方式：

1. **采样即压缩**：每秒通过 Arthas HTTP API 采集 1 个结构化样本（Eden / Survivor / Old / Metaspace、GC 收集器累计次数与耗时、线程、运行时），只在内存里保留最近 30 分钟的环形缓冲（最多 1800 条），不落盘原始日志。
2. **本地特征提取**：按 1 / 5 / 15 分钟窗口计算派生指标——分配速率、老年代增长率、GC 频率（次/分）、平均停顿、GC 时间占比、GC 后存活集估算、各内存池使用率等，并检测事件（年轻代 GC 过频、老年代/Full GC、老年代持续增长、Metaspace 增长等）。
3. **规则引擎诊断**：内置调优规则输出「现象 + 证据 + 建议参数 + 理由 + 置信度」的结构化结论（如 `-Xmx/-Xms`、`-XX:G1NewSizePercent`、`-XX:InitiatingHeapOccupancyPercent`、`-XX:MaxMetaspaceSize`、GC 收集器选择等）。
4. **AI 只吃摘要**：发送给 AI 的是一份压缩后的「分析包」（聚合指标表 + 规则初步结论 + 每分钟趋势 + 最多 10 条代表性样本），通常只有 **3–6 KB**，而不是原始日志。AI 返回结构化建议（JSON），未配置 AI 时本地诊断照常可用。
5. **导出报告**：一键生成 Markdown 调优报告（含分析摘要与 AI 结果），保存到应用数据目录的 `reports/`。

## 数据边界（如实说明）

Arthas `dashboard` 只提供各 GC 收集器的**累计**次数与耗时，因此：

- 能算：GC 类型、GC 频率、平均停顿（Δ耗时 / Δ次数）、GC 时间占比、各分代/Metaspace 使用与增长趋势。
- 不能直接得到：单次 GC 的最大停顿、每次 GC 前后的各分代占用（需要 GC 日志 `-Xlog:gc*` 或 JFR）。规则引擎会在未检测到 GC 日志参数时提示开启，便于后续获得单次 GC 细节。

## 本地规则引擎（企业级规则集，共 20 条）

规则同时参考启动参数、`vmoption` 生效参数与 dashboard 聚合指标，输出「现象 + 证据 + 建议参数 + 理由 + 置信度」：

- **堆与代际**：`heap-pressure`（堆余量不足，按存活集/峰值估算目标 -Xmx）、`heap-overprovisioned`（长期低使用率，可评估下调，低置信度）、`xms-xmx` / `xmx-explicit`、`young-gc-frequent`（年轻代 GC 频繁；G1 建议 G1NewSizePercent/G1MaxNewSizePercent，非 G1 建议 -Xmn/NewRatio）、`young-old-ratio`（NewRatio 过大/过小或 G1NewSizePercent 过高的代际比例失衡）、`young-pause-high`、`survivor-pressure`（Survivor 接近满载，TargetSurvivorRatio）。
- **GC 与收集器**：`gc-collector-choice`（明确列出当前「新生代收集器 + 老年代收集器」组合，并按 Serial→Copy+MarkSweepCompact、Parallel→PS Scavenge+PS MarkSweep、CMS→ParNew+CMS、G1→G1 Young+G1 Old 统一管理、ZGC/Shenandoah 给出保留/迁移/切换建议）、`gc-pause-target-tight`（G1 停顿目标过紧导致过度回收）、`gc-time-share-high`（GC 总耗时占比 ≥5%/10%）、`gc-zgc-eval`（JDK 17+ 停顿敏感场景评估 ZGC）、`g1-region-size`（≥16GiB 大堆 G1 显式 Region 大小）、`old-gc`（老年代/Full GC：增大堆、G1 IHOP=35 或迁移 G1）、`old-gen-growth`（老年代只涨不降）。
- **元空间与运行时**：`metaspace`、`compressed-class-space`（CCS 接近上限）、`codecache`（CodeHeap 接近已提交上限）、`thread-growth`（线程数持续增长，排查线程泄漏 / 评估 -Xss）。
- **基线保护**：`oom-dump`（HeapDumpOnOutOfMemoryError 现场保护）、`gc-logging`（开启 GC 日志）、`healthy`（整体健康）。
- 数据边界：Arthas dashboard 只提供累计 GC 次数/耗时，因此单次 GC 最大停顿、回收前后各分代精确占用仍需 GC 日志/JFR 补充；低置信度规则（如下调堆、Survivor、大堆 Region）建议在预发复测后采用。

## 使用

1. 启动应用 → 自动弹出本机 Java 进程列表（`jps -lm`）。
2. 选择目标进程 → 点击「监控此进程」→ 自动附加 Arthas（复用 `resources/arthas-boot.jar`，缓存目录为安装目录下的 `app-data/arthas-lib`）→ 开始采样。
3. 实时查看指标卡片、堆内存趋势、分代/Metaspace 趋势、GC 频率图、内存池条带与调优诊断。
4. 可选：在「AI 设置」中选择协议（**OpenAI 兼容** 或 **Anthropic Messages**），填写 Base URL / API Key / 模型名，点击「AI 分析」。
   - OpenAI 兼容示例：`https://api.openai.com/v1`、`https://api.deepseek.com`、本地 Ollama `http://127.0.0.1:11434/v1`。
   - Anthropic Messages 示例：`https://api.anthropic.com`（自动补 `/v1/messages`），模型如 `claude-sonnet-4-5`；也支持实现 Anthropic Messages 协议的代理/网关。
   - API Key 仅保存在本机 localStorage，由 Rust 后端（reqwest）发往你填写的地址。
   - **附加提示词**：AI 面板的「附加提示词」文本框可填写任意约束（如「不改动堆大小」「不要更换 GC 收集器类型」），或点击预设 chips 快速加入；内容保存在 localStorage，发送时作为「用户附加约束（必须严格遵守）」放在分析摘要之前，系统提示词也会要求 AI 不得输出违反约束的参数。
5. 「导出报告」将 Markdown 保存到 `app-data/reports/jvm-tuning-report-<时间>.md`。

## 界面与主题

- 视觉风格与 Arthas Studio 对齐：默认亮色主题（浅灰底 `#f1f4f8`、白色卡片、青绿 teal 主色 `#0d9488`），顶栏可一键切换深色（`#0a1120` 底 + `#2dd4bf` 主色），主题偏好保存在 localStorage。
- 监控主界面区块顺序：顶部关键指标卡片 → **堆内存趋势** → **堆内存池** → **分代 / Metaspace** → **非堆内存池** → **GC 频率** → **调优诊断**（右侧并排 AI 分析）→ **JVM 参数**（JVM 版本/系统/运行时长/GC 收集器/启动参数，位于页面最后）。
- 弹窗（JVM 选择器、AI 设置、分析摘要）使用 flex 居中 + 最大宽度约束，避免长路径文本把容器撑出窗口。
- 时序图与 Arthas Studio 同款交互：堆内存趋势显示「已用堆」（面积）与「已提交」（虚线）两条曲线及 GC 事件标记，悬停显示十字准星与 tooltip（时间、各序列数值、该点 GC 信息），聚焦后支持 ←/→/Home/End/Esc 键查看历史点。

## 技术栈与结构

- **桌面壳**：Tauri 2（Rust）+ React 18 + TypeScript + Vite。
- **后端**（`src-tauri/src/lib.rs`，复用 Arthas Studio 已验证的 Arthas 附加/HTTP 逻辑）：
  - `list_java_processes` / `attach_jvm` / `detach_jvm` / `shutdown_app`
  - `arthas_post`：直连本地 Arthas HTTP API（避免 WebView CORS）
  - `ai_chat`：AI 代理（reqwest + native-tls），支持两种协议：OpenAI 兼容 `/chat/completions`（Bearer 认证）与 Anthropic Messages `/v1/messages`（`x-api-key` + `anthropic-version: 2023-06-01`，`system` 顶层字段、`content[].text` 解析）
  - `save_report`：Markdown 报告落盘
- **前端**（`src/`）：
  - `lib/parse.ts`：dashboard 事件解析为 `DashboardSample`；`jvm` 命令解析为 `JvmInfo`（启动参数、收集器、堆上限）
  - `lib/metrics.ts`：窗口聚合指标、滚动 GC 频率
  - `lib/rules.ts`：本地规则引擎（堆余量、Xms/Xmx、年轻代频率/停顿、老年代/Full GC、老年代增长、Metaspace、GC 收集器选择、GC 日志）
  - `lib/digest.ts`：分析摘要（AI 输入）与报告生成
  - `lib/ai.ts`：AI 配置、系统提示词、结构化结果解析
  - `components/`：`TimeChart`（SVG 图表）、`JvmPicker`、`AiSettings`、`RecommendationCard`

## 开发 / 构建

```powershell
# 前端类型检查 + 构建
npm install
npm run build

# 运行 Rust 单元测试
cargo test --release --lib --manifest-path src-tauri/Cargo.toml

# 开发模式（Vite 1425 + Tauri）
npm run tauri dev

# 构建 release 可执行文件（需启用 custom-protocol 以嵌入前端资源）
cargo build --release --features tauri/custom-protocol --manifest-path src-tauri/Cargo.toml

# 纯逻辑测试（指标聚合 / 规则 / 摘要 / AI 解析，合成样本）
node_modules\.bin\esbuild.cmd scripts\logic-test.ts --bundle --platform=node --format=esm --outfile=scripts\logic-test.mjs
node scripts\logic-test.mjs
```

## 打包 NSIS 安装包

```powershell
powershell -ExecutionPolicy Bypass -File scripts\package-setup.ps1
```

或双击 `scripts\package-setup.bat`。脚本会把产物复制到 `artifacts\release\`。

## 已验证行为

- 指标聚合 / 规则引擎 / 摘要 / AI 结果解析：合成样本逻辑测试全部通过（含健康、堆压力+年轻代频繁、老年代 Full GC、老年代增长、Metaspace 增长、参数解析、摘要体积 < 12KB、AI JSON 解析等场景）。
- Rust 后端：12 个单元测试通过（含对本地 mock OpenAI 兼容服务的真实 HTTP 请求测试）。
- 端到端（真实安装目录运行 exe + 测试 JVM）：
  - 自动发现 JVM → 精确选择目标 → 自动附加 Arthas → 每秒采样，指标卡片 / 图表 / 内存池 / 诊断卡片正常渲染；
  - 对持续分配内存的测试 JVM，规则引擎检出「年轻代 GC 过于频繁（约 118 次/分）」「-Xms 小于 -Xmx」「开启 GC 日志」等建议；
  - 「查看分析摘要」弹窗显示约 3.7 KB 的压缩摘要（5 个章节齐全）；
  - 「导出报告」生成 Markdown 文件；
  - 配置本地 mock OpenAI 兼容接口后，「AI 分析」返回并渲染结构化建议（摘要、建议卡片、参数、后续步骤、token 用量）；
  - 「断开 → 再次附加」流程稳定（修复了旧附加实例端口被复用后误停新 Arthas 的问题）。
