param([ValidateSet('omp','omp-pulse')][string]$Program)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
# Only error categories from the disposable install, never response bodies.
trap {
  $code = ($_.FullyQualifiedErrorId -split ',')[0]
  if ($code -notmatch '^[.a-zA-Z0-9_-]+$') { $code = 'other' }
  Write-Output "FAIL PS $code $($_.Exception.GetType().Name) line $($_.InvocationInfo.ScriptLineNumber)"
  exit 1
}
$PSVersionTable.PSVersion.ToString()
if (Get-Command omp-pulse -ErrorAction SilentlyContinue) { throw 'Pulse already installed' }
if ($Program -eq 'omp') {
  if ((Get-Command omp -ErrorAction SilentlyContinue) -or (Test-Path "$HOME\.omp")) { throw 'not clean' }
  $pattern = '^irm https://omp.sh/install.ps1 '
} else {
  $pattern = '^ +irm .*/main/install.ps1 '
}
$guideLines = Get-Content README.md
$foundLine = @($guideLines | Select-String -Pattern $pattern)
if ($foundLine.Count -ne 1) { throw 'missing README command' }
$nextCommand = $guideLines[$foundLine[0].LineNumber]
$foundLine[0].Line | Invoke-Expression
$nextCommand | Invoke-Expression
& $Program --version
if ($LASTEXITCODE) { throw "Cannot run $Program" }
$dir = Split-Path (Get-Command $Program -CommandType Application).Source
if ($Program -eq 'omp') { $dir | Out-File $env:GITHUB_PATH -Encoding utf8 -Append }
else { Write-Output "INSTALLED_DIR:$dir" }
