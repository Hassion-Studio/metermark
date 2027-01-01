#Requires -Version 5.1
<#
  Metermark agent installer for Windows - __METERMARK_SITE__/install.ps1

    irm __METERMARK_SITE__/install.ps1 | iex

  Installs metermark.exe into %LOCALAPPDATA%\Metermark\bin (no administrator rights), verifies its
  SHA-256 against the published checksum, adds the folder to your user PATH, and runs `metermark setup`
  (connect to this server with an API key, import your local AI-tool history, classify, sync, and keep syncing every 15 minutes through
  a per-user scheduled task). What is sent, and what never is:
  __METERMARK_SITE__/docs/security-review.

  Environment:
    METERMARK_INSTALL_VERSION   pin a release (default: latest)
    METERMARK_NO_SETUP=1        install only; do not run `metermark setup`
    METERMARK_API_KEY           inherited by setup, so an unattended install needs no prompt
    METERMARK_SITE              the Metermark server to use (default: __METERMARK_SITE__)
    METERMARK_HOME              where to install (default: %LOCALAPPDATA%\Metermark)

  Runs the same under `irm | iex` and as a saved file (`powershell -ExecutionPolicy Bypass -File install.ps1`);
  only the file form exits with a code, because `exit` under `iex` would close your terminal.
#>
$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"   # Invoke-WebRequest is many times slower with the progress bar
try { [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12 } catch { }

$Site     = if ($env:METERMARK_SITE) { $env:METERMARK_SITE.TrimEnd("/") } else { "__METERMARK_SITE__" }
$Version  = if ($env:METERMARK_INSTALL_VERSION) { $env:METERMARK_INSTALL_VERSION } else { "latest" }
$LocalApp = if ($env:LOCALAPPDATA) { $env:LOCALAPPDATA } else { Join-Path $env:USERPROFILE "AppData\Local" }
$Prefix   = if ($env:METERMARK_HOME) { $env:METERMARK_HOME } else { Join-Path $LocalApp "Metermark" }
$BinDir   = Join-Path $Prefix "bin"
$Bin      = Join-Path $BinDir "metermark.exe"
$Platform = "windows-x64"
$script:SetupExit = 0

# ---- output --------------------------------------------------------------------------------------
# The same shape as the shell installer (one line per step, a dim detail), in ASCII so every console
# code page shows it; colour only where the host has one.
function Say([string]$What, [string]$Detail = "") {
  Write-Host "  + " -ForegroundColor Green -NoNewline
  if ($Detail) { Write-Host $What -NoNewline; Write-Host " - $Detail" -ForegroundColor DarkGray } else { Write-Host $What }
}
function Note([string]$Text) { Write-Host "  $Text" -ForegroundColor DarkGray }
function Fail([string]$What, [string]$Hint = "") {
  Write-Host "  x $What" -ForegroundColor Red
  if ($Hint) { Write-Host "  $Hint" }
  throw "metermark-install-failed"
}

function Install-Metermark {
  Write-Host ""
  Write-Host "  # " -ForegroundColor Blue -NoNewline; Write-Host "Metermark " -NoNewline; Write-Host "installer" -ForegroundColor DarkGray
  Write-Host ""

  # ---- platform ----------------------------------------------------------------------------------
  if (-not [Environment]::Is64BitOperatingSystem) { Fail "unsupported: 32-bit Windows" "Builds exist for 64-bit Windows (x64)." }
  $arch = if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { $env:PROCESSOR_ARCHITECTURE }
  if ($arch -eq "ARM64") { Say "platform" "$Platform (Windows on ARM runs the x64 build under emulation)" }
  elseif ($arch -eq "AMD64") { Say "platform" $Platform }
  else { Fail "unsupported CPU architecture: $arch" "Builds exist for x64. See $Site/docs/self-install" }

  # ---- which release -----------------------------------------------------------------------------
  if ($Version -eq "latest") {
    try { $manifest = Invoke-RestMethod -Uri "$Site/download/manifest.json" -Headers @{ accept = "application/json" } -UseBasicParsing }
    catch { Fail "could not read $Site/download/manifest.json" "If this is a fresh deployment the release may not be published yet; try again in a minute, or see $Site/docs/self-install." }
    $Resolved = [string]$manifest.version
    if (-not $Resolved) { Fail "could not read $Site/download/manifest.json" "The manifest has no version." }
    $AssetUrl = "$Site/download/metermark-$Platform"
    $SumUrl   = "$Site/download/metermark-$Platform.sha256"
    Say "latest release" $Resolved
  } else {
    $Resolved = $Version
    $AssetUrl = "$Site/download/metermark-$Platform`?version=$Version"
    $SumUrl   = "$Site/download/metermark-$Platform.sha256`?version=$Version"
    Say "pinned release" $Version
  }

  # ---- download + verify -------------------------------------------------------------------------
  $Tmp = Join-Path ([IO.Path]::GetTempPath()) ("metermark-" + [IO.Path]::GetRandomFileName())
  New-Item -ItemType Directory -Path $Tmp -Force | Out-Null
  try {
    $Exe = Join-Path $Tmp "metermark.exe"
    Note "downloading metermark $Resolved ($Platform)..."
    try { Invoke-WebRequest -Uri $AssetUrl -OutFile $Exe -UseBasicParsing } catch { Fail "download failed" "from $AssetUrl" }
    $SizeMB = [math]::Round((Get-Item $Exe).Length / 1MB)
    Say "downloaded metermark $Resolved" "$Platform - $SizeMB MB"
    try { $sumText = [string](Invoke-WebRequest -Uri $SumUrl -UseBasicParsing).Content } catch { Fail "checksum download failed" "from $SumUrl" }
    $Expected = ($sumText.Trim() -split '\s+')[0].ToLowerInvariant()
    $Actual = (Get-FileHash -Path $Exe -Algorithm SHA256).Hash.ToLowerInvariant()
    if (-not $Expected -or $Expected -ne $Actual) {
      Fail "checksum mismatch for $AssetUrl" "expected $Expected, got $Actual. Nothing was installed; try again, or ask whoever runs $Site."
    }
    Say "checksum verified" ("sha256 " + $Expected.Substring(0, 12) + "...")

    # ---- install (into the profile; never needs an administrator) --------------------------------
    New-Item -ItemType Directory -Path $BinDir -Force | Out-Null
    if (Test-Path $Bin) {
      # a running copy cannot be overwritten, but it can be renamed; the agent removes .old on its next update
      $Old = "$Bin.old"
      if (Test-Path $Old) { Remove-Item $Old -Force -ErrorAction SilentlyContinue }
      Move-Item -Path $Bin -Destination $Old -Force
    }
    Move-Item -Path $Exe -Destination $Bin -Force
    Say "installed" $Bin
  } finally {
    Remove-Item $Tmp -Recurse -Force -ErrorAction SilentlyContinue
  }

  # ---- PATH (user scope, persistent) and this session ----------------------------------------------
  $UserPath = [string][Environment]::GetEnvironmentVariable("Path", "User")
  if (-not (($UserPath -split ";") -contains $BinDir)) {
    $NewPath = if ($UserPath.Trim()) { $UserPath.TrimEnd(";") + ";" + $BinDir } else { $BinDir }
    [Environment]::SetEnvironmentVariable("Path", $NewPath, "User")
    Say "PATH" "added $BinDir (new terminals see it)"
  } else {
    Say "PATH" "already contains $BinDir"
  }
  if (-not (($env:Path -split ";") -contains $BinDir)) { $env:Path = "$BinDir;$env:Path" }

  # ---- setup ---------------------------------------------------------------------------------------
  if ($env:METERMARK_NO_SETUP -eq "1") {
    Write-Host ""
    Note "skipping setup (METERMARK_NO_SETUP=1). Run `"$Bin`" setup when ready."
    return
  }
  Write-Host ""
  Write-Host "  Handing off to metermark setup" -NoNewline; Write-Host " - connect, import, classify, sync, and the background schedule" -ForegroundColor DarkGray
  Write-Host ("  " + ("-" * 60)) -ForegroundColor DarkGray
  Write-Host ""
  # setup remembers the server it was installed from. METERMARK_API_KEY, when set, is inherited.
  if (-not $env:METERMARK_ENDPOINT) { $env:METERMARK_ENDPOINT = $Site }
  & $Bin setup
  $script:SetupExit = $LASTEXITCODE
}

$ok = $false
try { Install-Metermark; $ok = $true }
catch { if ("$_" -ne "metermark-install-failed") { Write-Host "  x $($_.Exception.Message)" -ForegroundColor Red } }
if ($PSCommandPath) { if ($ok) { exit $script:SetupExit } else { exit 1 } }
