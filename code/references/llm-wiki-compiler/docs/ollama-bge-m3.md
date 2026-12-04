# Ollama + bge-m3 向量化配置

这份文档只解决一件事：让 llmwiki 的 **embedding / semantic merge / 语义检索** 使用本机 Ollama 的 `bge-m3`，其中 chat 仍然走原来的 provider（例如 DeepSeek/OpenAI）。

> 重要：**chat provider 和 embedding provider 是两套配置。**
>
> - `LLMWIKI_PROVIDER=openai`（或 `anthropic` 等）负责写页/抽取；
> - `LLMWIKI_EMBEDDING_PROVIDER=ollama` 负责 bge-m3 向量；
> - 不要因为用了 Ollama，就把 chat provider 也改成 ollama。

---

## 1. Windows 安装与启动

### 1.1 安装

从 <https://ollama.com/download> 安装 Windows 版，或使用：

```powershell
winget install Ollama.Ollama
```

安装后重新打开 PowerShell，确认：

```powershell
ollama --version
```

### 1.2 拉取 bge-m3

```powershell
ollama pull bge-m3
ollama list
```

`bge-m3` 是 1024 维多语言 embedding 模型，适合中英文材料。

### 1.3 启动服务

Ollama 桌面版通常会自动启动服务。也可以手动启动：

```powershell
ollama serve
```

默认监听：

```text
http://127.0.0.1:11434
```

验证：

```powershell
curl.exe http://127.0.0.1:11434/api/tags
```

如果 `ollama list` 超时/`Connection refused`，说明 **没有服务在 11434 监听**，见第 6 节排查。

---

## 2. 环境变量（Windows PowerShell）

在运行 llmwiki 的同一个 PowerShell 窗口：

```powershell
$env:LLMWIKI_EMBEDDING_PROVIDER = "ollama"
$env:OLLAMA_HOST = "http://127.0.0.1:11434/v1"
$env:OLLAMA_EMBEDDINGS_HOST = "http://127.0.0.1:11434/v1"
$env:LLMWIKI_EMBEDDING_MODEL = "bge-m3"
$env:LLMWIKI_OUTPUT_LANG = "zh-CN"
```

关键点：

- `OLLAMA_HOST` 和 `OLLAMA_EMBEDDINGS_HOST` **必须带 `/v1`**，因为 llmwiki 走 OpenAI-compatible 的 `/v1/embeddings`。
- `LLMWIKI_EMBEDDING_MODEL=bge-m3`，不要写成 `nomic-embed-text`。
- `LLMWIKI_EMBEDDING_PROVIDER` 只影响向量；chat 仍由 `LLMWIKI_PROVIDER`、`LLMWIKI_MODEL`、`OPENAI_BASE_URL` 等控制。
- 如果你把变量写在 `.env` 里，`scripts/run-e2e.ps1` 会自动读取（见第 4 节）。

### 2.1 验证 embedding 接口

```powershell
curl.exe -X POST "http://127.0.0.1:11434/v1/embeddings" `
  -H "Content-Type: application/json" `
  -d '{\"model\":\"bge-m3\",\"input\":\"hello\"}'
```

返回里应该有：

```json
{"data":[{"embedding":[...]}]}
```

向量长度应为 **1024**。也可以用 PowerShell：

```powershell
$body = @{ model = "bge-m3"; input = "hello" } | ConvertTo-Json
Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:11434/v1/embeddings" `
  -ContentType "application/json" -Body $body
```

---

## 3. 与 llmwiki 的对应关系

| 用途 | 环境变量/代码 |
|---|---|
| embedding provider | `LLMWIKI_EMBEDDING_PROVIDER=ollama` |
| embedding endpoint | `OLLAMA_EMBEDDINGS_HOST=http://127.0.0.1:11434/v1` |
| Ollama chat base（通常不用） | `OLLAMA_HOST=http://127.0.0.1:11434/v1` |
| embedding model | `LLMWIKI_EMBEDDING_MODEL=bge-m3` |
| chat provider | `LLMWIKI_PROVIDER=openai` 等 |
| chat model | `LLMWIKI_MODEL=deepseek-v4-pro` 等 |

`compile --semantic-merge` 会用这个 embedding provider 计算概念相似度；页面发布后的语义检索也使用它。

### 3.1 用 compile 验证

```powershell
llmwiki compile --semantic-merge 0.83 --review --lang zh-CN
```

成功时会看到类似：

```text
Embeddings: 42 page(s), 132 chunk(s) embedded (4 batched requests).
```

如果只有 `pending-embeddings` / `awaiting embedding refresh`，说明 embedding 没成功，见第 6 节。

### 3.2 语义检索验证

在 wiki 项目目录：

```powershell
llmwiki query "英诺赛科的 8 英寸 GaN 产能优势"
```

如果 query 能返回相关页面，说明向量和检索路径都正常。

---

## 4. 一键端到端脚本（Windows）

仓库里有：

```text
scripts/run-e2e.ps1
scripts/pdf-to-wiki.mjs
```

用法：

```powershell
Set-ExecutionPolicy -Scope Process Bypass
.\scripts\run-e2e.ps1 `
  -PdfDir C:\data2 `
  -WikiDir C:\wiki-e2e `
  -FullSample 20
```

如果要同时跑发布后的 live full eval：

```powershell
.\scripts\run-e2e.ps1 -PdfDir C:\data2 -WikiDir C:\wiki-e2e -FullSample 20 -LiveEval
```

脚本会：

1. 读取仓库根目录或当前目录的 `.env`（如果存在）；
2. 默认设置 `LLMWIKI_EMBEDDING_PROVIDER=ollama`、`LLMWIKI_EMBEDDING_MODEL=bge-m3`、`OLLAMA_HOST/OLLAMA_EMBEDDINGS_HOST=11434/v1`；
3. 调用 `scripts/pdf-to-wiki.mjs`：
   - `ingest` 所有 PDF；
   - `compile --review --semantic-merge 0.83`；
   - `sanitize-wikilinks`；
   - 候选 **fast eval**；
   - 候选 **full eval**（默认 20 条 claim）；
   - 只有 fast 无 uncited/broken/changed、full 全部 2 分且无 judge error/conflict 的候选才会 approve；
   - approve 后 lint。

脚本不会绕过 candidates 直接发布。冲突候选会留在 `review list`，默认不会 approve。

### 4.1 运行记录

每次运行会在目标 wiki 的：

```text
.llmwiki/pdf-run-<随机>/
```

写：

- `eval-fast` 相关 citation issues；
- `eval-full.json`；
- `summary.json`；
- 发布/lint 相关日志。

---

## 5. macOS 的差异

macOS 上 Ollama.app 可能不是在 11434，而是私有端口（例如 `52227`）的 `llama-server`。  
如果你看到：

```bash
ollama list
# Error: timed out waiting for server to start
curl http://127.0.0.1:11434/api/tags
# Connection refused
```

但进程里有：

```text
llama-server ... --port 52227 --embedding
```

就改用：

```bash
export LLMWIKI_EMBEDDING_PROVIDER=ollama
export OLLAMA_HOST=http://127.0.0.1:52227/v1
export OLLAMA_EMBEDDINGS_HOST=http://127.0.0.1:52227/v1
export LLMWIKI_EMBEDDING_MODEL=bge-m3
```

`scripts/run-e2e.sh` 默认用 11434；可以用 `ENV_FILE=/path/.env` 指定配置文件，或先把 `OLLAMA_HOST` 指到实际端口再运行：

```bash
OLLAMA_HOST=http://127.0.0.1:52227/v1 \
OLLAMA_EMBEDDINGS_HOST=http://127.0.0.1:52227/v1 \
scripts/run-e2e.sh /path/to/pdfs /path/to/wiki
```

> 52227 是 Ollama.app 的私有端口，可能随版本/启动方式变化。长期稳定方案是让 `ollama serve` 监听 11434，或显式配置一个固定的 OpenAI-compatible embedding 服务。

---

## 6. 排查

### `ollama list` 超时 / 11434 连不上

- 确认 Ollama 桌面版已启动；
- 手动运行 `ollama serve`；
- 检查端口：

```powershell
Get-NetTCPConnection -LocalPort 11434 -ErrorAction SilentlyContinue
```

- 检查防火墙是否拦截本地回环（一般不会）；
- 不要同时让多个 Ollama 实例抢同一个端口。

### `/v1/embeddings` 404

- 确认 URL 是 `/v1/embeddings`，不是 `/api/embeddings`；
- 确认 `OLLAMA_HOST` 带 `/v1`；
- 确认模型已拉取：`ollama list` 里有 `bge-m3`。

### 401/403

本地 Ollama 通常不需要 key。  
如果你设置了 `OPENAI_EMBEDDINGS_BASE_URL`/`OPENAI_API_KEY`，可能覆盖了 Ollama 配置。  
确保 `LLMWIKI_EMBEDDING_PROVIDER=ollama`，并让 `OLLAMA_EMBEDDINGS_HOST` 指向 Ollama。

### `pending-embeddings`

`lint`/`status` 报：

```text
N page(s) awaiting embedding refresh
```

说明发布时 embedding 没有成功。  
用同一组 Ollama 环境变量重跑：

```powershell
llmwiki compile
```

成功后 `.llmwiki/pending-embeddings.json` 会清空。

### 维度/模型不一致

`bge-m3` 是 1024 维。  
不要和 `nomic-embed-text` 等其他模型混用；切换模型会改变 embedding store 的指纹，需要重新 embed。

### 路径含中文/空格

Windows 上用引号：

```powershell
.\scripts\run-e2e.ps1 -PdfDir "C:\我的资料\data2" -WikiDir "C:\我的资料\wiki"
```

---

## 7. 最小检查清单

```text
[ ] ollama --version 正常
[ ] ollama list 里有 bge-m3
[ ] curl http://127.0.0.1:11434/api/tags 正常
[ ] /v1/embeddings 返回 1024 维向量
[ ] LLMWIKI_EMBEDDING_PROVIDER=ollama
[ ] OLLAMA_HOST / OLLAMA_EMBEDDINGS_HOST 都以 /v1 结尾
[ ] LLMWIKI_EMBEDDING_MODEL=bge-m3
[ ] compile --semantic-merge 输出 Embeddings: ...
[ ] lint/status 没有 pending-embeddings
```

全部通过后再跑 `scripts/run-e2e.ps1`。
