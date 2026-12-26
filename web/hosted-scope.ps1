$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
if (Get-Command omp-pulse -ErrorAction SilentlyContinue) { throw 'Already installed' }
$lines = Get-Content README.md
$block = @($lines | Select-String -Pattern '^ +irm .*/main/install.ps1 ')
if ($block.Count -ne 1) { throw 'Missing command' }
$install = $block[0].Line
$addPath = $lines[$block[0].LineNumber]
if ($env:SCRIPT -eq 'Proposed') { $install = $install.Replace('/main/install.ps1', "/$env:GITHUB_SHA/install.ps1") }
$ErrorActionPreference = 'Continue'
$Base = $Tmp = $Zip = 'untouched'
$originalTls = [Net.ServicePointManager]::SecurityProtocol
$install | iex
$addPath | iex
$vars = $Base -eq 'untouched' -and $Tmp -eq 'untouched' -and $Zip -eq 'untouched'
$tls = [Net.ServicePointManager]::SecurityProtocol -eq $originalTls
Write-Host "Caller: Continue to $ErrorActionPreference, variables preserved: $vars, TLS preserved: $tls"
$exe = (Get-Command omp-pulse -CommandType Application -ErrorAction Stop).Source
if ($exe -ne "$env:LOCALAPPDATA\Programs\omp-pulse\omp-pulse.exe") { throw 'Wrong path' }
& $exe --version
if ($LASTEXITCODE) { exit $LASTEXITCODE }
if ($env:SCRIPT -eq 'Public') {
  if ($ErrorActionPreference -ne 'Stop' -or $vars) { throw 'Public installer changed since the report' }
} else {
  if ($ErrorActionPreference -ne 'Continue' -or !$vars -or !$tls) { throw 'Caller changed' }
  Split-Path $exe | Out-File $env:GITHUB_PATH -Encoding utf8 -Append
}
