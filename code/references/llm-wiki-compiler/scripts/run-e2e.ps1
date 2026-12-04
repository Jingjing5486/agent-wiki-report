# End-to-end on Windows PowerShell:
#   .\scripts\run-e2e.ps1 -PdfDir C:\data2 -WikiDir C:\wiki -FullSample 20
# It loads .env from the repo root (or current directory), sets Ollama bge-m3
# defaults, then runs scripts/pdf-to-wiki.mjs.
param(
  [Parameter(Mandatory = $true)][string]$PdfDir,
  [Parameter(Mandatory = $true)][string]$WikiDir,
  [int]$FullSample = 20,
  [string]$EnvFile = "",
  [switch]$LiveEval
)
$ErrorActionPreference = "Stop"
$Repo = Split-Path -Parent $PSScriptRoot
if ([string]::IsNullOrWhiteSpace($EnvFile)) {
  foreach ($candidate in @((Join-Path $Repo ".env"), (Join-Path (Get-Location) ".env"))) {
    if (Test-Path $candidate) { $EnvFile = $candidate; break }
  }
}
if ($EnvFile -and (Test-Path $EnvFile)) {
  foreach ($line in Get-Content -LiteralPath $EnvFile) {
    $trimmed = $line.Trim()
    if (-not $trimmed -or $trimmed.StartsWith("#") -or -not $trimmed.Contains("=")) { continue }
    $parts = $trimmed -split "=", 2
    $name = ($parts[0].Trim() -replace "^export\s+", "")
    $value = $parts[1].Trim()
    if ($value.Length -ge 2 -and (($value.StartsWith('"') -and $value.EndsWith('"')) -or ($value.StartsWith("'") -and $value.EndsWith("'")))) {
      $value = $value.Substring(1, $value.Length - 2)
    }
    Set-Item -Path "Env:$name" -Value $value
  }
  Write-Host "Loaded env: $EnvFile"
}
if (-not $env:LLMWIKI_EMBEDDING_PROVIDER) { $env:LLMWIKI_EMBEDDING_PROVIDER = "ollama" }
if (-not $env:LLMWIKI_EMBEDDING_MODEL) { $env:LLMWIKI_EMBEDDING_MODEL = "bge-m3" }
if (-not $env:OLLAMA_HOST) { $env:OLLAMA_HOST = "http://127.0.0.1:11434/v1" }
if (-not $env:OLLAMA_EMBEDDINGS_HOST) { $env:OLLAMA_EMBEDDINGS_HOST = $env:OLLAMA_HOST }
if (-not $env:LLMWIKI_OUTPUT_LANG) { $env:LLMWIKI_OUTPUT_LANG = "zh-CN" }
$script = Join-Path $Repo "scripts/pdf-to-wiki.mjs"
$nodeArgs = @($script, $PdfDir, $WikiDir, "--full-sample", "$FullSample")
if ($LiveEval) { $nodeArgs += "--live-eval" }
& node @nodeArgs
exit $LASTEXITCODE
