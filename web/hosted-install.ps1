$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$PSVersionTable.PSVersion.ToString()
if ((Get-Command omp,omp-pulse -ErrorAction SilentlyContinue) -or (Test-Path "$HOME\.omp")) { throw 'not clean' }
$guideLines = Get-Content README.md
foreach ($pattern in @('^irm https://omp.sh/install.ps1 ', '^ +irm .*/main/install.ps1 ')) {
  $foundLine = @($guideLines | Select-String -Pattern $pattern)
  if ($foundLine.Count -ne 1) { throw 'missing README command' }
  $nextCommand = $guideLines[$foundLine[0].LineNumber]
  $download = $foundLine[0].Line
  if ($env:INSTALL_SOURCE -eq 'Candidate') { $download = $download.Replace('/main/install.ps1', "/$env:GITHUB_SHA/install.ps1") }
  $download | Invoke-Expression
  $nextCommand | Invoke-Expression
}
omp --version
omp-pulse --version
foreach ($exe in @('omp','omp-pulse')) {
  Split-Path (Get-Command $exe -CommandType Application).Source | Out-File $env:GITHUB_PATH -Encoding utf8 -Append
}
