# Agent Wiki project code

[带统计的端到端运行指南](tools/wiki-profiler/README.md) · [六组指标](../docs/wiki-compiler-metrics.md) · [基线](../docs/benchmarks/data2-baseline.md)

## Layout

- [tools/wiki-profiler/](tools/wiki-profiler/README.md) — 前置检查、PDF 编译、审核发布与成本报告。
- [references/llm-wiki-compiler/](references/llm-wiki-compiler/README.md) — 本分支编译器源码及原始脚本。[上游项目](https://github.com/atomicstrata/llm-wiki-compiler)
- `apps/searchwiki-poc/`: SearchWiki pipeline, prompts, configuration templates, tests, and project docs.
- `apps/wiki-demo/`: Wiki generation demo, prompts, tools, configuration templates, tests, and project docs.
- `references/raptor-data-demo/`: RAPTOR experiment runner and tree renderer. It expects the prepared corpus and API credentials to be supplied locally.
- `references/raptor/`: Upstream RAPTOR Python source with its license and dependency metadata.

Copy `.env.example` to `.env` and fill credentials locally before running a demo. Never commit `.env`.
