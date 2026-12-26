param([ValidateSet('omp','omp-pulse','update')][string]$Program)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
# Only error categories from the disposable install, never response bodies.
$step = 'start'
trap {
  $code = ($_.FullyQualifiedErrorId -split ',')[0]
  if ($code -notmatch '^[.a-zA-Z0-9_-]+$') { $code = 'other' }
  Write-Output "FAIL PS $code $($_.Exception.GetType().Name) line $($_.InvocationInfo.ScriptLineNumber)"
  if ($_.Exception.Response.StatusCode) { Write-Output "Download HTTP $([int]$_.Exception.Response.StatusCode)" }
  $which = 'other'
  foreach ($name in @('irm','iex','Invoke-RestMethod','Invoke-Expression','New-Item','Join-Path','Invoke-WebRequest','Get-FileHash','Copy-Item','Remove-Item','Get-Content','Write-Host','Expand-Archive','Get-Command','omp','omp-pulse')) {
    if ($_.Exception.CommandName -eq $name -or $_.TargetObject -eq $name -or $_.InvocationInfo.MyCommand.Name -eq $name) { $which = $name; break }
  }
  Write-Output "AT PS $step $which"
  exit 1
}
$PSVersionTable.PSVersion.ToString()
if ($Program -ne 'update' -and (Get-Command omp-pulse -ErrorAction SilentlyContinue)) { throw 'Pulse already installed' }
$guideLines = Get-Content README.md
if ($Program -eq 'update') {
  $Program = 'omp-pulse'
  $step = 'reinstall'
  $guideLines = Get-Content docs/user/windows.md
  $pattern = '^irm .*/main/install.ps1 '
  Set-Location $env:RUNNER_TEMP
  if (Test-Path 'install.ps1') { throw 'not an empty install folder' }
} elseif ($Program -eq 'omp') {
  if ((Get-Command omp -ErrorAction SilentlyContinue) -or (Test-Path "$HOME\.omp")) { throw 'not clean' }
  $pattern = '^irm https://omp.sh/install.ps1 '
} else {
  $pattern = '^ +irm .*/main/install.ps1 '
}
$foundLine = @($guideLines | Select-String -Pattern $pattern)
if ($foundLine.Count -ne 1) { throw 'missing README command' }
$nextCommand = $guideLines[$foundLine[0].LineNumber]
$step = 'install'
$command = $foundLine[0].Line
if ($Program -eq 'omp-pulse' -and $env:INSTALL_SOURCE -eq 'Candidate') {
  $command = $command.Replace('/main/install.ps1', "/$env:GITHUB_SHA/install.ps1")
}
$command | Invoke-Expression
$step = 'path'
$nextCommand | Invoke-Expression
$step = 'version'
& $Program --version
if ($LASTEXITCODE) { throw "Cannot run $Program" }
$dir = Split-Path (Get-Command $Program -CommandType Application).Source
if ($Program -eq 'omp') { $dir | Out-File $env:GITHUB_PATH -Encoding utf8 -Append }
else { Write-Output "INSTALLED_DIR:$dir" }
