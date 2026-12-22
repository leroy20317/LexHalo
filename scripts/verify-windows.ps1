<#
.SYNOPSIS
    LexHalo Windows x64 分步构建与核验脚本。
.DESCRIPTION
    执行 Windows 平台的预检、OCR 资源构建与离线准备、类型检查、前端构建、测试、
    Rust 引擎与桌面测试、格式规范、Release 编译、NSIS 安装包打包以及 SHA-256 校验和生成。
    脚本严格 fail-fast，各阶段外部命令非零立即退出。
    根据脚本所在目录动态定位仓库根目录，并在结束时恢复调用方工作目录。
    不执行应用安装、不变更系统权限、不触发 GitHub 发布。
.PARAMETER Stage
    指定运行阶段，可选：
    All, Preflight, Ocr, Typecheck, FrontendBuild, FrontendTests,
    EngineTests, DesktopTests, Format, ReleaseBuild, Installer, Checksums
#>

[CmdletBinding()]
param(
    [ValidateSet("All", "Preflight", "Ocr", "Typecheck", "FrontendBuild", "FrontendTests", "EngineTests", "DesktopTests", "Format", "ReleaseBuild", "Installer", "Checksums")]
    [string]$Stage = "All",
    [switch]$Release
)

$ErrorActionPreference = "Stop"

# 动态定位仓库根目录，记录原始调用路径以便在结束时恢复
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
if (-not $ScriptDir) {
    $ScriptDir = $PSScriptRoot
}
$RepoRoot = (Resolve-Path (Join-Path $ScriptDir "..")).Path
$OriginalLocation = Get-Location

function Invoke-Step {
    param(
        [string]$Name,
        [scriptblock]$Action
    )
    Write-Host "[LexHalo Windows Verify] 正在执行: $Name" -ForegroundColor Cyan
    & $Action
    if ($LASTEXITCODE -ne 0) {
        Write-Error "[LexHalo Windows Verify] 步骤 '$Name' 失败，退出码: $LASTEXITCODE"
        exit $LASTEXITCODE
    }
}

function Invoke-Preflight {
    Write-Host "[LexHalo Windows Verify] Preflight: 检查目标系统与工具链环境..." -ForegroundColor Yellow

    # 1. 检查真实 Windows x64 系统
    $isWin = $false
    if ($PSVersionTable.PSEdition -eq "Core") {
        $isWin = $IsWindows
    } else {
        $isWin = ([System.Environment]::OSVersion.Platform -eq [System.PlatformID]::Win32NT)
    }
    if (-not $isWin) {
        Write-Error "[LexHalo Windows Verify] Preflight 失败: 当前操作系统不是 Windows。"
        exit 1
    }

    $is64 = [System.Environment]::Is64BitOperatingSystem -and ($env:PROCESSOR_ARCHITECTURE -eq "AMD64" -or $env:PROCESSOR_ARCHITEW6432 -eq "AMD64")
    if (-not $is64) {
        Write-Error "[LexHalo Windows Verify] Preflight 失败: 当前环境不是 64 位 x64 (AMD64) 架构。"
        exit 1
    }

    # 2. 检查 Node.js 24+
    $nodeVerRaw = (node -v 2>$null)
    if ($LASTEXITCODE -ne 0 -or -not $nodeVerRaw) {
        Write-Error "[LexHalo Windows Verify] Preflight 失败: 找不到 Node.js 或执行失败。"
        exit 1
    }
    $nodeVerStr = $nodeVerRaw.Trim().TrimStart('v')
    $nodeMajor = [int]($nodeVerStr.Split('.')[0])
    if ($nodeMajor -lt 24) {
        Write-Error "[LexHalo Windows Verify] Preflight 失败: Node.js 版本要求 24+，当前版本为 v$nodeVerStr"
        exit 1
    }
    Write-Host "  - Node.js: v$nodeVerStr (满足 24+)" -ForegroundColor Green

    # 3. 检查 pnpm 10.33+
    $pnpmVerRaw = (pnpm -v 2>$null)
    if ($LASTEXITCODE -ne 0 -or -not $pnpmVerRaw) {
        Write-Error "[LexHalo Windows Verify] Preflight 失败: 找不到 pnpm 或执行失败。"
        exit 1
    }
    $pnpmVerStr = $pnpmVerRaw.Trim()
    $pnpmParts = $pnpmVerStr.Split('.')
    $pnpmMajor = [int]$pnpmParts[0]
    $pnpmMinor = [int]$pnpmParts[1]
    if ($pnpmMajor -lt 10 -or ($pnpmMajor -eq 10 -and $pnpmMinor -lt 33)) {
        Write-Error "[LexHalo Windows Verify] Preflight 失败: pnpm 版本要求 10.33+，当前版本为 $pnpmVerStr"
        exit 1
    }
    Write-Host "  - pnpm: $pnpmVerStr (满足 10.33+)" -ForegroundColor Green

    # 4. 检查 Rust 工具链：host 必须为 x86_64-pc-windows-msvc，target 必须已安装
    $rustVvRaw = (rustc -vV 2>$null)
    if ($LASTEXITCODE -ne 0 -or -not $rustVvRaw) {
        Write-Error "[LexHalo Windows Verify] Preflight 失败: rustc 未安装或执行失败。"
        exit 1
    }
    $hostLine = ($rustVvRaw | Where-Object { $_ -match "^host:\s*(.+)$" })
    if (-not $hostLine -or $hostLine -notmatch "x86_64-pc-windows-msvc") {
        Write-Error "[LexHalo Windows Verify] Preflight 失败: Rust host 工具链不是 x86_64-pc-windows-msvc ($hostLine)。"
        exit 1
    }
    Write-Host "  - Rust host: x86_64-pc-windows-msvc (已就绪)" -ForegroundColor Green

    $installedTargets = (rustup target list --installed 2>$null)
    if ($LASTEXITCODE -ne 0 -or $installedTargets -notcontains "x86_64-pc-windows-msvc") {
        Write-Error "[LexHalo Windows Verify] Preflight 失败: Rust 目标 x86_64-pc-windows-msvc 未安装。请执行 'rustup target add x86_64-pc-windows-msvc'"
        exit 1
    }
    Write-Host "  - Rust target: x86_64-pc-windows-msvc (已就绪)" -ForegroundColor Green

    # 5. 检查 Visual Studio C++ 工具链 (MSVC x64) 与实际 Windows SDK
    $vswherePath = "${env:ProgramFiles(x86)}\Microsoft Visual Studio\Installer\vswhere.exe"
    $vsInstallPath = $null
    if (Test-Path $vswherePath) {
        $vsInstallPath = (& $vswherePath -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath 2>$null)
    }
    if (-not $vsInstallPath) {
        $standardPaths = @(
            "${env:ProgramFiles}\Microsoft Visual Studio\2022\Community",
            "${env:ProgramFiles}\Microsoft Visual Studio\2022\Professional",
            "${env:ProgramFiles}\Microsoft Visual Studio\2022\Enterprise",
            "${env:ProgramFiles}\Microsoft Visual Studio\2022\BuildTools",
            "${env:ProgramFiles(x86)}\Microsoft Visual Studio\2019\Community",
            "${env:ProgramFiles(x86)}\Microsoft Visual Studio\2019\Professional",
            "${env:ProgramFiles(x86)}\Microsoft Visual Studio\2019\Enterprise",
            "${env:ProgramFiles(x86)}\Microsoft Visual Studio\2019\BuildTools"
        )
        foreach ($cand in $standardPaths) {
            if (Test-Path $cand) {
                $vsInstallPath = $cand
                break
            }
        }
    }
    if (-not $vsInstallPath -and $env:VCINSTALLDIR) {
        $vsInstallPath = (Resolve-Path (Join-Path $env:VCINSTALLDIR "..\..")).Path
    }

    $hasMsvc = $false
    if ($vsInstallPath) {
        $msvcDir = Join-Path $vsInstallPath "VC\Tools\MSVC"
        if (Test-Path $msvcDir) {
            $latestMsvc = Get-ChildItem -Path $msvcDir -Directory | Sort-Object Name -Descending | Select-Object -First 1
            if ($latestMsvc) {
                $clPath = Join-Path $latestMsvc.FullName "bin\Hostx64\x64\cl.exe"
                $linkPath = Join-Path $latestMsvc.FullName "bin\Hostx64\x64\link.exe"
                if ((Test-Path $clPath) -and (Test-Path $linkPath)) {
                    $hasMsvc = $true
                    Write-Host "  - MSVC x64 工具链: $($latestMsvc.Name)" -ForegroundColor Green
                }
            }
        }
    }
    if (-not $hasMsvc) {
        $clCmd = (Get-Command "cl.exe" -ErrorAction SilentlyContinue)
        if ($clCmd -and $clCmd.Source -match '[\\/]Hostx64[\\/]x64[\\/]cl.exe$' -and (Test-Path (Join-Path (Split-Path $clCmd.Source) "link.exe"))) {
            $hasMsvc = $true
            Write-Host "  - MSVC 编译器 (PATH): $($clCmd.Source)" -ForegroundColor Green
        }
    }
    if (-not $hasMsvc) {
        Write-Error "[LexHalo Windows Verify] Preflight 失败: 未找到 Visual Studio C++ (MSVC x64) 编译工具链。"
        exit 1
    }

    $sdkDir = $null
    if ($env:WindowsSdkDir -and (Test-Path $env:WindowsSdkDir)) {
        $sdkDir = $env:WindowsSdkDir
    } else {
        $sdkKitsPath = "${env:ProgramFiles(x86)}\Windows Kits\10"
        if (Test-Path $sdkKitsPath) {
            $sdkDir = $sdkKitsPath
        }
    }
    if (-not $sdkDir) {
        Write-Error "[LexHalo Windows Verify] Preflight 失败: 未找到 Windows Kits 10 SDK 目录。"
        exit 1
    }

    $includeRoot = Join-Path $sdkDir "Include"
    $libRoot = Join-Path $sdkDir "Lib"
    if ((-not (Test-Path $includeRoot)) -or (-not (Test-Path $libRoot))) {
        Write-Error "[LexHalo Windows Verify] Preflight 失败: Windows SDK 缺少 Include 或 Lib 目录 ($sdkDir)。"
        exit 1
    }

    $sdkVersions = Get-ChildItem -Path $includeRoot -Directory | Sort-Object Name -Descending
    $sdkValid = $false
    foreach ($ver in $sdkVersions) {
        $ucrtAssert = Join-Path $ver.FullName "ucrt\assert.h"
        $umWindows = Join-Path $ver.FullName "um\windows.h"
        $sharedHeader = Join-Path $ver.FullName "shared\sdkddkver.h"
        $kernelLib = Join-Path $libRoot "$($ver.Name)\um\x64\kernel32.lib"
        $ucrtLib = Join-Path $libRoot "$($ver.Name)\ucrt\x64\ucrt.lib"

        if ((Test-Path $ucrtAssert -PathType Leaf) -and (Test-Path $umWindows -PathType Leaf) -and (Test-Path $sharedHeader -PathType Leaf) -and (Test-Path $kernelLib -PathType Leaf) -and (Test-Path $ucrtLib -PathType Leaf)) {
            $sdkValid = $true
            Write-Host "  - Windows 10 SDK: $($ver.Name) (头文件与 x64 库已完整验证)" -ForegroundColor Green
            break
        }
    }
    if (-not $sdkValid) {
        Write-Error "[LexHalo Windows Verify] Preflight 失败: 未找到包含完整 ucrt/assert.h、um/windows.h、shared 与 x64 链接库的 Windows SDK。"
        exit 1
    }

    # 6. 检查 CMake
    $cmakeVerRaw = (cmake --version 2>$null)
    if ($LASTEXITCODE -ne 0 -or -not $cmakeVerRaw) {
        Write-Error "[LexHalo Windows Verify] Preflight 失败: 找不到 cmake 或执行失败。"
        exit 1
    }
    $cmakeVerFirst = ($cmakeVerRaw | Select-Object -First 1)
    Write-Host "  - CMake: $cmakeVerFirst" -ForegroundColor Green

    Write-Host "[LexHalo Windows Verify] Preflight 检查全部通过！" -ForegroundColor Green
}

function Invoke-Ocr {
    $buildScript = "scripts/build-windows-ocr.mjs"
    $prepareScript = "scripts/prepare-windows-ocr.mjs"

    if (-not (Test-Path $buildScript)) {
        Write-Error "[LexHalo Windows Verify] OCR 失败: 缺少构建脚本 $buildScript"
        exit 1
    }
    if (-not (Test-Path $prepareScript)) {
        Write-Error "[LexHalo Windows Verify] OCR 失败: 缺少资源准备脚本 $prepareScript"
        exit 1
    }

    # 明确先 build 成功，再执行 prepare
    Invoke-Step "OCR 生产构建 (build-windows-ocr.mjs)" {
        node scripts/build-windows-ocr.mjs
    }
    Invoke-Step "OCR 离线资源准备 (prepare-windows-ocr.mjs)" {
        node scripts/prepare-windows-ocr.mjs
    }
}

function Invoke-Typecheck {
    Invoke-Step "TypeScript 类型检查" {
        pnpm typecheck
    }
}

function Invoke-FrontendBuild {
    Invoke-Step "前端打包构建" {
        pnpm build
    }
}

function Invoke-FrontendTests {
    Invoke-Step "前端测试 (pnpm test)" {
        pnpm test
    }
}

function Invoke-EngineTests {
    Invoke-Step "Rust Engine 测试" {
        pnpm engine:test
    }
}

function Invoke-DesktopTests {
    $previousTestResources = $env:LEXHALO_WINDOWS_TEST_RESOURCES
    $env:LEXHALO_WINDOWS_TEST_RESOURCES = "1"
    $features = if ($Release) { "desktop,custom-protocol" } else { "desktop" }
    $cargoArgs = @("test", "--manifest-path", "src-tauri/Cargo.toml", "--features", $features, "--target", "x86_64-pc-windows-msvc", "--lib")
    if ($Release) {
        $cargoArgs += "--release"
    }
    try {
        Invoke-Step "桌面端 Rust 测试 (x86_64-pc-windows-msvc desktop lib)" {
            & cargo @cargoArgs
        }
    } finally {
        $env:LEXHALO_WINDOWS_TEST_RESOURCES = $previousTestResources
    }
}

function Invoke-Format {
    Invoke-Step "代码格式与规范检查 (前端与 Rust)" {
        pnpm format:check
    }
    Invoke-Step "Rust 格式检查" {
        cargo fmt --manifest-path src-tauri/Cargo.toml --check
    }
}

function Invoke-ReleaseBuild {
    Invoke-Step "Tauri Release 构建 (--no-bundle)" {
        pnpm tauri build --features desktop --target x86_64-pc-windows-msvc --no-bundle
    }
}

function Invoke-Installer {
    Invoke-Step "Tauri NSIS 安装包打包 (--bundles nsis)" {
        pnpm tauri bundle --features desktop --target x86_64-pc-windows-msvc --bundles nsis
    }
}

function Invoke-Checksums {
    Write-Host "[LexHalo Windows Verify] 校验 NSIS 安装包产物与哈希..." -ForegroundColor Yellow
    $bundleDir = "src-tauri/target/x86_64-pc-windows-msvc/release/bundle/nsis"
    if (-not (Test-Path $bundleDir)) {
        Write-Error "[LexHalo Windows Verify] 校验失败: 目标打包目录不存在: $bundleDir"
        exit 1
    }

    $nsisFiles = Get-ChildItem -Path $bundleDir -Filter "*.exe" -File
    if (-not $nsisFiles -or $nsisFiles.Count -eq 0) {
        Write-Error "[LexHalo Windows Verify] 校验失败: 未在 $bundleDir 发现任何 NSIS 安装包 (.exe) 文件"
        exit 1
    }

    $hashList = @()
    foreach ($file in $nsisFiles) {
        $hashResult = Get-FileHash -Path $file.FullName -Algorithm SHA256
        $line = "$($hashResult.Hash.ToLower())  $($file.Name)"
        $hashList += $line
        Write-Host "  - NSIS 安装包: $($file.Name)" -ForegroundColor Green
        Write-Host "    SHA-256: $($hashResult.Hash.ToLower())" -ForegroundColor Gray
    }

    $checksumFile = Join-Path $bundleDir "SHA256SUMS"
    $checksumText = ($hashList -join "`n") + "`n"
    [System.IO.File]::WriteAllText(
        (Join-Path $RepoRoot $checksumFile),
        $checksumText,
        [System.Text.UTF8Encoding]::new($false)
    )
    Write-Host "[LexHalo Windows Verify] SHA256SUMS 校验清单已生成: $checksumFile" -ForegroundColor Green
}

try {
    Set-Location $RepoRoot

    switch ($Stage) {
        "Preflight" { Invoke-Preflight }
        "Ocr" { Invoke-Ocr }
        "Typecheck" { Invoke-Typecheck }
        "FrontendBuild" { Invoke-FrontendBuild }
        "FrontendTests" { Invoke-FrontendTests }
        "EngineTests" { Invoke-EngineTests }
        "DesktopTests" { Invoke-DesktopTests }
        "Format" { Invoke-Format }
        "ReleaseBuild" { Invoke-ReleaseBuild }
        "Installer" { Invoke-Installer }
        "Checksums" { Invoke-Checksums }
        "All" {
            Invoke-Preflight
            Invoke-Ocr
            Invoke-Typecheck
            Invoke-FrontendBuild
            Invoke-FrontendTests
            Invoke-EngineTests
            Invoke-DesktopTests
            Invoke-Format
            Invoke-ReleaseBuild
            Invoke-Installer
            Invoke-Checksums
            Write-Host "[LexHalo Windows Verify] 所有 Windows 验证阶段均已成功完成！(未安装应用，未触发外部发布)" -ForegroundColor Green
        }
        default {
            Write-Error "未知 Stage: $Stage"
            exit 1
        }
    }
} finally {
    Set-Location $OriginalLocation
}
