<#
.SYNOPSIS
  Install kimi-acp from the project's GitHub releases.

.DESCRIPTION
  On Windows the executable goes under the per-user Programs directory (the
  same convention VS Code, GitHub CLI's user install and most modern Windows
  CLIs use), so no administrator rights are needed:

    %LOCALAPPDATA%\Programs\kimi-acp\kimi-acp.exe

  The archive is checked against the published .sha256 before anything is
  installed. The install directory is not added to PATH automatically; the
  script prints the one line that does it.

.PARAMETER Version
  Release to install, for example 0.38.0. Defaults to the latest release.

.PARAMETER Dir
  Install directory. Defaults to %LOCALAPPDATA%\Programs\kimi-acp.

.PARAMETER BaseUrl
  Release host, or a directory of built assets: the archive is read from
  <url>/kimi-acp-<target>.zip. Needs -Version.

.PARAMETER DryRun
  Print what would happen and change nothing.

.EXAMPLE
  irm https://raw.githubusercontent.com/luckzylp/kimi-code-acp/main/scripts/install.ps1 | iex

.EXAMPLE
  .\install.ps1 -Version 0.38.0 -Dir "$env:USERPROFILE\bin"
#>
[CmdletBinding()]
param(
    [string]$Version = '',
    [string]$Dir = '',
    [string]$BaseUrl = '',
    [switch]$DryRun
)

$ErrorActionPreference = 'Stop'
$Repo = 'luckzylp/kimi-code-acp'
$DefaultBase = "https://github.com/$Repo/releases"

function Fail([string]$Message) {
    Write-Error "kimi-acp install: $Message" -ErrorAction Stop
}

# A dropped connection or a TLS reset mid-download is common enough that one
# attempt is not an install; retry a few times before giving up.
function Get-Url([string]$Uri, [string]$OutFile) {
    $attempts = 5
    for ($attempt = 1; $attempt -le $attempts; $attempt++) {
        try {
            Invoke-WebRequest -Uri $Uri -OutFile $OutFile -UseBasicParsing
            return
        } catch {
            if ($attempt -eq $attempts) { throw }
            Start-Sleep -Seconds ([Math]::Min(2 * $attempt, 10))
        }
    }
}

# 1. Platform and architecture, in the names the release assets use.
$architecture = [System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture
$arch = switch ($architecture) {
    'X64' { 'x64' }
    'Arm64' { 'arm64' }
    default { Fail "unsupported architecture: $architecture" }
}
$target = "win32-$arch"

# 2. Install directory: per-user Programs, no elevation.
if (-not $Dir) {
    $Dir = if ($env:KIMI_ACP_INSTALL_DIR) { $env:KIMI_ACP_INSTALL_DIR } else { Join-Path $env:LOCALAPPDATA 'Programs\kimi-acp' }
}
if (-not $Version -and $env:KIMI_ACP_VERSION) { $Version = $env:KIMI_ACP_VERSION }
if (-not $BaseUrl -and $env:KIMI_ACP_BASE_URL) { $BaseUrl = $env:KIMI_ACP_BASE_URL }

# The latest tag, from the release page's redirect: `github.com/<repo>/releases/latest`
# answers with `/releases/tag/vX.Y.Z` and is not subject to the API's per-IP
# limit, which a shared address reaches quickly. The API answers the same
# question when the redirect cannot be read.
function Resolve-LatestTag {
    $location = $null
    try {
        $response = Invoke-WebRequest -Uri "https://github.com/$Repo/releases/latest" -MaximumRedirection 0 -UseBasicParsing -ErrorAction Stop
        $location = $response.Headers['Location']
    } catch {
        $response = $_.Exception.Response
        if ($response -ne $null) { $location = $response.Headers['Location'] }
    }
    if (-not $location) {
        try {
            return (Invoke-RestMethod -Uri "https://api.github.com/repos/$Repo/releases/latest").tag_name
        } catch {
            return $null
        }
    }
    if ($location -match '/releases/tag/(.+)$') { return $Matches[1] }
    return $null
}

if (-not $Version) {
    if ($BaseUrl) { Fail 'a -BaseUrl needs a -Version (there is no "latest" in a plain directory)' }
    $Version = Resolve-LatestTag
    if (-not $Version) { Fail 'could not resolve the latest release; pass -Version' }
}
$Version = $Version -replace '^v', ''

$archive = "kimi-acp-$target.zip"
if ($BaseUrl) {
    $url = "$($BaseUrl.TrimEnd('/'))/$archive"
} else {
    $url = "$($DefaultBase.TrimEnd('/'))/download/v$Version/$archive"
}
$sumUrl = "$url.sha256"
$exe = Join-Path $Dir 'kimi-acp.exe'

Write-Host "kimi-acp $Version ($target)"
Write-Host "  from $url"
Write-Host "  to   $exe"

if ($DryRun) { return }

# 3. Fetch, verify, unpack.
$tmp = Join-Path ([System.IO.Path]::GetTempPath()) ("kimi-acp-install-" + [guid]::NewGuid().ToString('n'))
New-Item -ItemType Directory -Path $tmp | Out-Null
try {
    $zip = Join-Path $tmp $archive
    Get-Url -Uri $url -OutFile $zip
    $sumFile = Join-Path $tmp "$archive.sha256"
    Get-Url -Uri $sumUrl -OutFile $sumFile

    $expected = ((Get-Content -Raw $sumFile).Trim() -split '\s+')[0]
    if (-not $expected) { Fail 'the published checksum is empty' }
    $actual = (Get-FileHash -Path $zip -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($actual -ne $expected.ToLowerInvariant()) {
        Fail "checksum mismatch for $archive`n  expected $expected`n  actual   $actual"
    }

    $unpacked = Join-Path $tmp 'unpacked'
    Expand-Archive -Path $zip -DestinationPath $unpacked -Force
    New-Item -ItemType Directory -Path $Dir -Force | Out-Null
    Copy-Item -Path (Join-Path $unpacked 'kimi-acp.exe') -Destination $exe -Force
} finally {
    Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue
}

Write-Host "installed $exe"

# 4. Say what the shell still needs.
$userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
$onPath = ($userPath -split ';') -contains $Dir
if ($onPath) {
    Write-Host 'run: kimi-acp --version'
} else {
    Write-Host ''
    Write-Host "$Dir is not on PATH. Add it for this session:"
    Write-Host "  `$env:Path = `"$Dir;`$env:Path`""
    Write-Host 'and for new sessions:'
    Write-Host "  [Environment]::SetEnvironmentVariable('Path', `"$Dir;`$env:Path`", 'User')"
}

Write-Host ''
Write-Host 'Point Zed at it as a custom agent:'
Write-Host "  `"command`": `"$exe`""
