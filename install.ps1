# Grayt Bridge setup, in one step: creates your config (if missing), runs the self-test, and
# registers + installs the plugin in Claude Code. It does not change Codex's or OpenCode's settings.
#   .\install.ps1                 first install: agents work in whatever project Claude Code has open
#   .\install.ps1 -Folder D:\Code  also approve D:\Code (and everything under it) for any session
#   .\install.ps1 -Update         pick up a new version after pulling/editing this folder
#   .\install.ps1 -SkipRegister   only config + self-test
param([string]$Folder, [switch]$Update, [switch]$SkipRegister)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$stateDir = if ($env:GRAYT_BRIDGE_HOME) { $env:GRAYT_BRIDGE_HOME } else { Join-Path $HOME ".grayt-bridge" }
$config = Join-Path $stateDir "config.json"

if (-not (Get-Command codex -ErrorAction SilentlyContinue) -and -not (Get-Command opencode -ErrorAction SilentlyContinue)) {
  Write-Warning "Neither codex nor opencode was found on PATH. Install at least one: npm install -g @openai/codex, or npm install -g opencode-ai."
}
foreach ($tool in "node", "git") {
  if (-not (Get-Command $tool -ErrorAction SilentlyContinue)) { Write-Warning "$tool was not found on PATH." }
}

New-Item -ItemType Directory -Force $stateDir | Out-Null
if (Test-Path $config) {
  Write-Host "Keeping existing config: $config"
} else {
  $cfg = [ordered]@{
    allowed_folders      = @(if ($Folder) { @{ path = (Resolve-Path $Folder).Path; network = $false; allow_full_access = $false } })
    follow_claude_project = $true
    max_parallel         = 2
    task_timeout_minutes = 60
    default_effort       = "medium"
    usage_floor_percent  = 5
    usage_warn_percent   = 15
    review_required      = $true
    protected_paths      = @(".env", "**/*.pem", "**/secrets/**")
    memory               = @{ inject = $true; max_chars = 12000 }
  }
  $json = $cfg | ConvertTo-Json -Depth 5
  [System.IO.File]::WriteAllText($config, $json, (New-Object System.Text.UTF8Encoding $false))
  $what = if ($Folder) { "the project Claude Code has open, plus $Folder" } else { "the project Claude Code has open" }
  Write-Host "Created $config (agents may work in $what). See config.example.json for every option."
}

Write-Host "`nSelf-test:"
$req = '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"bridge_selftest","arguments":{}}}'
$out = $req | node (Join-Path $root "server\server.js")
($out | ConvertFrom-Json).result.content[0].text

if ($SkipRegister) { return }
if (-not (Get-Command claude -ErrorAction SilentlyContinue)) {
  Write-Host "`nThe claude CLI is not on PATH. In Claude Code, run:"
  Write-Host "  /plugin marketplace add $root"
  Write-Host "  /plugin install grayt-bridge@grayt-bridge-local"
  return
}
$known = (claude plugin marketplace list 2>$null | Out-String) -match "grayt-bridge-local"
if (-not $known) {
  Write-Host "`nRegistering the local marketplace..."
  claude plugin marketplace add $root
} else {
  claude plugin marketplace update grayt-bridge-local
}
$installed = (claude plugin list 2>$null | Out-String) -match "grayt-bridge@grayt-bridge-local"
if ($installed) {
  Write-Host "Updating the plugin..."
  claude plugin update grayt-bridge@grayt-bridge-local
} else {
  Write-Host "Installing the plugin..."
  claude plugin install grayt-bridge@grayt-bridge-local
}
Write-Host "`nDone. Restart open Claude Code sessions (or run /reload-plugins) to load the new version."
