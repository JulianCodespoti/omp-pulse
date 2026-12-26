# omp-pulse installer for Windows (PowerShell 5.1 compatible).
#
# Downloads the release binary for this machine's architecture, verifies its
# SHA256 against the release's SHA256SUMS file, and installs it to
# %LOCALAPPDATA%\Programs\omp-pulse.
#
# After reviewing the script, run it from its folder in PowerShell:
#   .\install.ps1
#   $env:OMP_PULSE_VERSION = "0.1.0"; .\install.ps1   # pin a version
#
# If PowerShell blocks the script, stop. Keep your security settings on.
# On a managed computer, ask your IT team whether you can run Pulse.

# The README pipes this whole file to iex in the user's window. Run it in
# a child scope so Stop and the installer variables don't outlive the paste.
& {
$ErrorActionPreference = "Stop"

# --- detect architecture ------------------------------------------------------
$Arch = $env:PROCESSOR_ARCHITECTURE
if ($Arch -ne "AMD64") {
    throw "Unsupported architecture: $Arch (omp-pulse currently publishes only x86_64 Windows builds)"
}

# Shared networks can exhaust GitHub's anonymous API quota (403) while the
# downloads still work. Read the version from the release manifest instead.
$Releases = "https://github.com/JulianCodespoti/omp-pulse/releases"
$Pin = $env:OMP_PULSE_VERSION
$Base = if ($env:OMP_PULSE_BASE_URL) { $env:OMP_PULSE_BASE_URL } elseif ($Pin) { "$Releases/download/v$Pin" } else { "$Releases/latest/download" }
$InstallDir = Join-Path $env:LOCALAPPDATA "Programs\omp-pulse"
$Tmp = Join-Path $env:TEMP ("omp-pulse-install-" + [Guid]::NewGuid().ToString("N"))

# SecurityProtocol is process-wide, so the child scope alone can't restore it.
$PreviousProtocol = [Net.ServicePointManager]::SecurityProtocol
New-Item -ItemType Directory -Force -Path $Tmp | Out-Null
try {
    # Older Windows PowerShell defaults to TLS 1.0, which GitHub rejects.
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

    # Read SHA256SUMS FIRST: it is the release's manifest, and an older release
    # may not carry this platform.
    # Saved to a file because release assets are served as
    # application/octet-stream, for which Windows PowerShell 5.1 returns
    # .Content as a byte array rather than text.
    $SumsFile = Join-Path $Tmp "SHA256SUMS"
    Invoke-WebRequest -Uri "$Base/SHA256SUMS" -OutFile $SumsFile -UseBasicParsing
    $Sums = Get-Content -Path $SumsFile -Raw
    $Expected = $null
    foreach ($Line in ($Sums -split "`r?`n")) {
        if ($Line -cmatch '^([0-9a-fA-F]{64})\s+\*?omp-pulse-([0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z.+-]+)?)-x86_64-pc-windows-msvc\.zip\s*$') {
            if ($Pin -and $Pin -cne $Matches[2]) { continue }
            if ($Expected) { throw "Multiple Windows x86_64 binaries in $Base/SHA256SUMS" }
            $Expected = $Matches[1]
            $Version = $Matches[2]
        }
    }
    if (-not $Expected) {
        throw "No Windows x86_64 binary in $Base/SHA256SUMS. Build from source: https://github.com/JulianCodespoti/omp-pulse#build-from-source"
    }

    # A new release can become latest between requests. Fetch the exact one.
    if (-not $env:OMP_PULSE_BASE_URL) { $Base = "$Releases/download/v$Version" }
    $Asset = "omp-pulse-$Version-x86_64-pc-windows-msvc.zip"
    Write-Host "Downloading $Asset"
    $Zip = Join-Path $Tmp $Asset
    Invoke-WebRequest -Uri "$Base/$Asset" -OutFile $Zip -UseBasicParsing

    Write-Host "Verifying SHA256"
    # A tool started in PowerShell 7 can pass its module path on to Windows
    # PowerShell 5.1, where Get-FileHash then disappears. Stream the archive
    # through .NET in both shells without changing the user's module path.
    $Hasher = [Security.Cryptography.SHA256]::Create()
    $Stream = $null
    try {
        $Stream = [IO.File]::OpenRead($Zip)
        $Actual = [BitConverter]::ToString($Hasher.ComputeHash($Stream)).Replace("-", "").ToLowerInvariant()
    }
    finally {
        if ($Stream) { $Stream.Dispose() }
        $Hasher.Dispose()
    }
    if ($Actual -ne $Expected) { throw "SHA256 mismatch: expected $Expected, got $Actual" }

    Write-Host "Installing to $InstallDir"
    New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null
    # The same inherited path loads PowerShell 7's Expand-Archive, which
    # calls an overload absent from .NET Framework. The two-argument form
    # works in both runtimes and the temporary directory is fresh.
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    [IO.Compression.ZipFile]::ExtractToDirectory($Zip, $Tmp)
    Copy-Item -Path (Join-Path $Tmp "omp-pulse.exe") -Destination $InstallDir -Force
}
finally {
    [Net.ServicePointManager]::SecurityProtocol = $PreviousProtocol
    Remove-Item -Recurse -Force $Tmp -ErrorAction SilentlyContinue
}

Write-Host "Installed $InstallDir\omp-pulse.exe"
$OnPath = $env:Path -split ";" | Where-Object { $_ -and $_.TrimEnd("\") -eq $InstallDir }
if (-not $OnPath) {
    Write-Host ""
    # Do not use setx: it expands/truncates PATH and %PATH% is cmd.exe syntax.
    $QuotedDir = $InstallDir.Replace("'", "''")
    Write-Host "For this PowerShell session:"
    Write-Host ("  `$env:Path += ';' + '" + $QuotedDir + "'")
    Write-Host "For future sessions, add the installation directory to your user Path in Windows Environment Variables."
}
Write-Host ""
Write-Host "next step: run  omp-pulse setup"
}
