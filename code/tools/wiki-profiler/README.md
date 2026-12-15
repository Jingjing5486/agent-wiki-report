# PDF → Wiki 与运行统计

从仓库根目录执行下列命令。适用于 macOS、Linux 和 WSL 的 Bash。需要 Node.js 24+、npm、Python 3.9+、Ollama 和 DeepSeek API 密钥。Python 仅用标准库。

## 1. 首次安装

```bash
git clone -b updated https://github.com/Jingjing5486/agent-wiki-report.git
cd agent-wiki-report
node -v
python3 --version
npm --prefix code/references/llm-wiki-compiler ci --include=dev
npm --prefix code/references/llm-wiki-compiler run build
```

已在仓库内时跳过 clone 和 cd。若 Node 低于 24，先切换版本。启动 Ollama 应用或在独立终端运行 `ollama serve`，再执行以下命令。

```bash
ollama pull bge-m3
cp -n code/tools/wiki-profiler/.env.example code/tools/wiki-profiler/.env
nano code/tools/wiki-profiler/.env
```

填入 DEEPSEEK_API_KEY，按 Ctrl+O、回车、Ctrl+X。已有配置可直接使用 --env-file。终端导出的同名变量优先于文件。只填 DeepSeek 密钥时自动设置 OpenAI 兼容接口和非思考模式。若另设 LLMWIKI_PROVIDER=openai，需自行配置 OPENAI_API_KEY、OPENAI_BASE_URL 和模型。

## 2. 检查输入与环境

```bash
PDF_DIR="/替换为你的PDF目录"
bash code/tools/wiki-profiler/preflight.sh --input "$PDF_DIR"
```

仅读取目录第一层 PDF。检查依赖、插桩、文件可读性、输出父目录、可用空间，检查默认 Ollama 模型，模拟并发、429 和写页重试。看到 [PASS] 后可运行。预检只检查密钥配置，不验证账户余额或远程授权。会写入本地构建缓存和临时自测文件。

## 3. 完整运行

```bash
bash code/tools/wiki-profiler/run-e2e.sh \
  --input "$PDF_DIR" --output "$PWD/runs" \
  --name baseline --sample 20 --concurrency 5
```

自动预检后实际调用模型并计费。每次创建全新目录，终端打印 RUN_DIR。文本层导入 → 抽取 → 语义合并（0.83，金融规则）→ 写页及校验 → 链接清理 → 候选 full / fast → 筛选及本地发布 → lint → live full → 统计报告。默认使用 bge-m3，输出上限 4096。支持 --help。

| 参数 | 默认及含义 |
|---|---|
| --input | 必填，PDF 文件夹 |
| --output | 仓库 runs/，下方自动建立名称、UTC 时间和进程号组成的子目录 |
| --name | baseline，允许文字、数字、下划线和短横线 |
| --sample | 20，候选与发布后各自的抽样上限 |
| --concurrency | 命令行优先，其次是 LLMWIKI_COMPILE_CONCURRENCY，默认 5，范围 1–50 |
| --env-file | 工具目录 .env，可指定其他配置文件 |
| --repo | 默认使用仓库 code/references/llm-wiki-compiler |
| --check-only | 仅检查，与 preflight.sh 等价 |

原始脚本见 [compiler](../../references/llm-wiki-compiler/README.md)。统计版从源码临时构建，另行编排 SDK 调用，固定执行 live eval。编译错误会停止发布，合并页、语义失败、证据异常及非普通审核状态留审。judge 不可用时保守留审。写页重试由写页校验触发，语义留审不会自动重写。未实现断点续跑。

## 4. 查看日志和结果

在新终端将下面的路径替换成终端打印的 RUN_DIR 值。Ctrl+C 只退出该终端的跟踪。

```bash
RUN_DIR="/替换为本次运行目录"
tail -f "$RUN_DIR/logs/console.log"
```

运行结束后在 macOS 打开结果。Linux 可在文件管理器中打开相同文件。

```bash
open "$RUN_DIR/statistics/report.html"
open "$RUN_DIR/wiki-project/wiki"
cat "$RUN_DIR/statistics/summary.md"
```

| 位置 | 内容 |
|---|---|
| manifest.json、instrumentation.json、pricing.json | 输入哈希、Git 版本、实际配置、源码与提示词文件哈希、计价快照 |
| logs/events.jsonl、logs/stage-timing.jsonl | 逐任务事件与原生阶段计时 |
| usage/、reports/、result.json | 用量、候选与审核记录、运行状态 |
| wiki-project/wiki/index.md | 发布后的 Wiki 索引 |
| statistics/sources.csv、concepts.csv、llm-calls.csv | 来源、页面和模型调用明细 |
| statistics/cost-analysis.csv、retry-analysis.csv | 费用和重写归因 |
| statistics/concurrency.csv、scale-estimation.csv | 峰值并发、分位数和规模推演 |

本地输出含资料和候选全文，默认 runs/ 已忽略。自定义输出建议放在仓库外。只需重新生成报告时，在仓库根目录执行下列命令，不会调用模型。支持旧版根目录 events.jsonl，旧记录没有 pricing.json 时使用工具内价格表。

```bash
python3 code/tools/wiki-profiler/report.py "$RUN_DIR"
```

## 5. 排查与复核

- 缺少 typescript 或 esbuild 时，重新安装含开发依赖的 npm 包。缺少插桩点时先核对 compiler 版本。
- Ollama 不可达时检查 `ollama list` 和 OLLAMA_HOST，默认本机 11434。401 或 余额错误需检查账号配置。
- 有输出目录但运行失败时查看 logs/console.log 与 reports/compile.json。若统计核对失败，检查 summary.json 和 usage/。再次启动会新建 Wiki 并重新计费。
- 仅持有历史 data2 日志时可运行 `python3 code/tools/wiki-profiler/tests/test-report.py "$RUN_DIR"` 核对固定基线。该测试只适用原始 10 篇历史记录，不适用于新生成的数据。

[六组指标](../../../docs/wiki-compiler-metrics.md) · [data2 基线](../../../docs/benchmarks/data2-baseline.md)
