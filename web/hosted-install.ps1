$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$PSVersionTable.PSVersion.ToString()
if ((Get-Command omp,omp-pulse -ErrorAction SilentlyContinue) -or (Test-Path "$HOME\.omp")) { throw 'not clean' }
irm https://omp.sh/install.ps1 | iex
& "$env:LOCALAPPDATA\omp\omp.exe" --version
(Get-Content README.md | Where-Object { $_ -match '^ *irm .*/main/install.ps1 \| iex$' }) | iex
& "$env:LOCALAPPDATA\Programs\omp-pulse\omp-pulse.exe" --version
if (-not (Get-Command omp-pulse -ErrorAction SilentlyContinue)) {
  Write-Host '::error::omp-pulse not on PATH after install'
  'PATH_MISSING=yes' | Out-File $env:GITHUB_ENV -Encoding utf8 -Append
}
"$env:LOCALAPPDATA\omp" | Out-File $env:GITHUB_PATH -Encoding utf8 -Append
"$env:LOCALAPPDATA\Programs\omp-pulse" | Out-File $env:GITHUB_PATH -Encoding utf8 -Append
