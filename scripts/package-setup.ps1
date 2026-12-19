# Build the NSIS setup installer for JVM Tuner.
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$ProjectDir = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$SrcTauriDir = Join-Path $ProjectDir 'src-tauri'
$ReleaseDir = Join-Path $ProjectDir 'artifacts\release'
$TauriConfigPath = Join-Path $SrcTauriDir 'tauri.conf.json'

# The project keeps its build tools and caches on E:\MyDevelopTool.
$NodeDir = 'E:\MyDevelopTool\nodejs'
$NpmCmd = Join-Path $NodeDir 'npm.cmd'
$CargoHome = 'E:\MyDevelopTool\rust\.cargo'
$RustupHome = 'E:\MyDevelopTool\rust\.rustup'
$CargoBin = Join-Path $CargoHome 'bin'
$MingwBin = 'E:\MyDevelopTool\msys2\msys64\mingw64\bin'
$NsisHome = 'E:\MyDevelopTool\cache\tauri\NSIS-3.13'
$NsisBin = Join-Path $NsisHome 'Bin'
$BuildTemp = 'E:\MyDevelopTool\tmp'
$BuildLocalAppData = 'E:\MyDevelopTool\cache\LocalAppData'
$NpmCache = 'E:\MyDevelopTool\cache\npm'

$requiredFiles = @(
    (Join-Path $NodeDir 'node.exe'),
    $NpmCmd,
    (Join-Path $CargoBin 'cargo.exe'),
    (Join-Path $CargoBin 'rustc.exe'),
    (Join-Path $NsisBin 'makensis.exe')
)
foreach ($path in $requiredFiles) {
    if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { throw "Required build tool not found: $path" }
}
foreach ($path in @($RustupHome, $MingwBin, $BuildTemp, $BuildLocalAppData)) {
    if (-not (Test-Path -LiteralPath $path -PathType Container)) { throw "Required build directory not found: $path" }
}
foreach ($path in @($TauriConfigPath, (Join-Path $ProjectDir 'package.json'))) {
    if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { throw "Project file not found: $path" }
}

$env:CARGO_HOME = $CargoHome
$env:RUSTUP_HOME = $RustupHome
$env:TMP = $BuildTemp
$env:TEMP = $BuildTemp
$env:LOCALAPPDATA = $BuildLocalAppData
$env:npm_config_cache = $NpmCache
$env:NSISDIR = $NsisHome
$env:PATH = "$NodeDir;$CargoBin;$MingwBin;$NsisHome;$NsisBin;$env:PATH"
New-Item -ItemType Directory -Force -Path $NpmCache | Out-Null

$tauriInfo = [IO.File]::ReadAllText($TauriConfigPath) | ConvertFrom-Json
$version = [string]$tauriInfo.version
if ([string]::IsNullOrWhiteSpace($version)) { throw 'Could not read version from tauri.conf.json.' }

Write-Host "Building JVM Tuner $version (NSIS setup only)..." -ForegroundColor Cyan
Push-Location $ProjectDir
try {
    & $NpmCmd --prefix $ProjectDir run tauri -- build --bundles nsis --no-sign
    if ($LASTEXITCODE -ne 0) { throw "Tauri build failed with exit code $LASTEXITCODE." }
} finally {
    Pop-Location
}

$setupName = 'JVM Tuner_' + $version + '_x64-setup.exe'
$setupSource = Join-Path $SrcTauriDir ('target\release\bundle\nsis\' + $setupName)
if (-not (Test-Path -LiteralPath $setupSource -PathType Leaf)) { throw "Setup file not found: $setupSource" }
New-Item -ItemType Directory -Force -Path $ReleaseDir | Out-Null
$setupDestination = Join-Path $ReleaseDir $setupName
Copy-Item -LiteralPath $setupSource -Destination $setupDestination -Force
$setupFile = Get-Item -LiteralPath $setupDestination

Write-Host ''
Write-Host ('Created: ' + $setupFile.FullName) -ForegroundColor Green
Write-Host ('Size: {0:N2} MiB' -f ($setupFile.Length / 1MB)) -ForegroundColor Green
Write-Host ('Version: ' + $version) -ForegroundColor Green
