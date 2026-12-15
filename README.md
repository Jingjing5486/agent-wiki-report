# Agent Wiki 项目

本仓库包含工作流报告、项目源码和参考实现。[工作流报告](./llm-wiki-compiler-workflow.html) · [代码目录](./code/README.md) · [发布副本说明](./README.txt)

## 端到端运行与成本统计

[安装、前置检查、PDF 转 Wiki 和查看报告](code/tools/wiki-profiler/README.md) · [指标定义](docs/wiki-compiler-metrics.md) · [10 篇实测](docs/benchmarks/data2-baseline.md)

完成配置后从仓库根目录执行 `bash code/tools/wiki-profiler/run-e2e.sh --input "/PDF目录" --sample 20 --concurrency 5`。每次新建 Wiki 并自动输出耗时、用量和重写报告。

## 从资料文件夹生成 Wiki

以下命令适用于 Bash 或 zsh。先在仓库根目录构建本项目的编译器，需要 Node.js 24 或更高版本。后续命令在同一个终端执行。

```sh
compiler_dir="$PWD/code/references/llm-wiki-compiler"
(cd "$compiler_dir" && npm ci && npm run build)
wiki() { node "$compiler_dir/dist/cli.js" "$@"; }
wiki compile --help
```

### 配置模型

聊天模型负责抽取概念和撰写页面。已有可用配置时可直接沿用。以下以 DeepSeek 的 OpenAI 兼容接口为例，在本地环境设置 `OPENAI_API_KEY` 为你的 DeepSeek 密钥，并指定账户可用的模型 ID。

```sh
export LLMWIKI_PROVIDER=openai
export OPENAI_BASE_URL=https://api.deepseek.com
export LLMWIKI_MODEL='替换为可用的模型ID'
export LLMWIKI_OPENAI_EXTRA_BODY='{"thinking":{"type":"disabled"}}'
```

自动语义合并另用本机 Ollama 计算概念向量。启动 Ollama 后执行以下命令，首次使用需下载 BGE-M3。

```sh
ollama pull bge-m3
export LLMWIKI_EMBEDDING_PROVIDER=ollama
export LLMWIKI_EMBEDDING_MODEL=bge-m3
```

### 导入、编译和审核

将下面的路径换成实际路径。资料目录保存原文，Wiki 工作目录保存导入结果、缓存、候选和正式页面。请选择资料目录之外的位置作为 Wiki 工作目录。

```sh
source_dir="/绝对路径/原始资料"
wiki_dir="/绝对路径/我的Wiki"
mkdir -p "$wiki_dir" && cd "$wiki_dir"

find "$source_dir" -type f \( -iname '*.md' -o -iname '*.txt' -o -iname '*.pdf' \) -exec node "$compiler_dir/dist/cli.js" ingest '{}' \;
wiki compile --semantic-merge 0.83 --review
wiki review list
```

编译器先按 slug 汇总同名概念，再按向量相似度分组，将合并后的主题和来源交给写页模块。阈值 0.83 来自本项目的财报实验，其他语料可通过候选审核调整阈值。财报材料可在编译命令中加 `--semantic-finance`，启用公司、报告期和标题范围检查。

从列表中复制候选 ID，逐页查看正文、来源和引用后批准。批准后的 Markdown 位于 `wiki/concepts/`。

```sh
candidate_id='替换为候选ID'
wiki review show "$candidate_id"
wiki review approve "$candidate_id"
wiki lint
wiki view --open
```

### 手动调整合并方案

自动编译会将本次方案写到 Wiki 工作目录的 `.llmwiki/semantic-merge-plan.json`。如发现误合并，复制方案，编辑其中的组或别名，再用手动方案生成待审页。

```sh
cp .llmwiki/semantic-merge-plan.json selected-plan.json
# 编辑 selected-plan.json 后执行
wiki compile --review --concept-merge-plan selected-plan.json
```

向量缓存在同一项目的 `.llmwiki/concept-vector-*.json`。后续编译可复用模型配置和输入文本一致的向量。评估集的三类标签、阈值对比及逐例结果见[语义合并实验说明](./code/apps/wiki-demo/semantic_merge/README.md)。
