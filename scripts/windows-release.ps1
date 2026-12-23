#Requires -Version 7.0
<#
.SYNOPSIS
  OfferRouter Windows 本机发布脚本（PowerShell 7）。

.DESCRIPTION
  Daily   （默认）本机 cargo build --locked（debug 增量），可选 -RunTests；不上传、不安装。
  Package 正式本机打包：干净工作区/版本 tag/锁文件校验 + 测试 + Tauri nsis/msi +
          portable + AI tar，输出到独立目录；不上传。
  Publish 通过与 Package 相同的门槛与测试，额外检查远程 tag 和该 tag 的 test job，
          用本机四件完整包更新 GitHub Release 并刷新 latest.json。

  签名设置保持原样：不绕过签名、不覆盖 tauri 配置，Tauri/Windows 签名环境变量原样
  传给子进程且不写入日志。本项目不使用云编译，也不在这里安装或上传日常构建。
#>
[CmdletBinding()]
param(
    [ValidateSet('Daily', 'Package', 'Publish')]
    [string]$Mode = 'Daily',

    [Alias('Test', 'WithTests', 'Tests')]
    [switch]$RunTests,

    [string]$OutputDir = ''
)

$ErrorActionPreference = 'Stop'
if (Get-Variable -Name PSNativeCommandUseErrorActionPreference -ErrorAction SilentlyContinue) {
    $PSNativeCommandUseErrorActionPreference = $false
}

$script:RepoRoot = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$script:Target = 'x86_64-pc-windows-msvc'
$script:MetaFileName = '.windows-release.json'
$script:PortableName = 'OfferRouter-portable-x64.exe'
$script:AiArchiveName = "OfferRouter-AI-$($script:Target).tar.gz"
$script:SecretToken = ''

function Assert-WindowsHost {
    if (-not $IsWindows) {
        throw 'scripts/windows-release.ps1 仅支持 Windows 本机运行。'
    }
}

function Protect-Secret {
    param([AllowNull()][string]$Text)
    if ($null -eq $Text) { return '' }
    if (-not [string]::IsNullOrEmpty($script:SecretToken)) {
        return $Text.Replace($script:SecretToken, '***')
    }
    return $Text
}

function Resolve-CommandPath {
    param([Parameter(Mandatory = $true)][string]$Name)
    $cmd = Get-Command -Name $Name -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($null -eq $cmd) {
        throw "缺少依赖命令：$Name"
    }
    return $cmd.Source
}

function ConvertTo-CmdArgument {
    param([AllowNull()][string]$Value)
    if ($null -eq $Value) { return '""' }
    return '"' + ($Value -replace '"', '\"') + '"'
}

function Invoke-Captured {
    param(
        [Parameter(Mandatory = $true)][string]$FilePath,
        [string[]]$Arguments = @(),
        [hashtable]$Environment = @{}
    )
    $resolved = Resolve-CommandPath -Name $FilePath
    $psi = [System.Diagnostics.ProcessStartInfo]::new()
    $psi.UseShellExecute = $false
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.CreateNoWindow = $true
    $psi.WorkingDirectory = (Get-Location).Path

    if ($resolved -match '(?i)\.(cmd|bat)$') {
        $psi.FileName = $env:ComSpec
        $quoted = @($resolved) + $Arguments | ForEach-Object { ConvertTo-CmdArgument ([string]$_) }
        $psi.Arguments = '/d /s /c "' + ($quoted -join ' ') + '"'
    }
    else {
        $psi.FileName = $resolved
        foreach ($arg in $Arguments) {
            $psi.ArgumentList.Add([string]$arg)
        }
    }
    foreach ($key in $Environment.Keys) {
        if ($null -eq $Environment[$key]) {
            [void]$psi.Environment.Remove([string]$key)
        }
        else {
            $psi.Environment[[string]$key] = [string]$Environment[$key]
        }
    }

    $process = [System.Diagnostics.Process]::new()
    $process.StartInfo = $psi
    try {
        [void]$process.Start()
        $stdoutTask = $process.StandardOutput.ReadToEndAsync()
        $stderrTask = $process.StandardError.ReadToEndAsync()
        $process.WaitForExit()
        $stdout = $stdoutTask.GetAwaiter().GetResult()
        $stderr = $stderrTask.GetAwaiter().GetResult()
        return [pscustomobject]@{
            ExitCode = $process.ExitCode
            StdOut   = Protect-Secret $stdout
            StdErr   = Protect-Secret $stderr
        }
    }
    finally {
        $process.Dispose()
    }
}

function Invoke-Checked {
    param(
        [Parameter(Mandatory = $true)][string]$Label,
        [Parameter(Mandatory = $true)][string]$FilePath,
        [string[]]$Arguments = @()
    )
    Write-Host "==> $Label"
    $display = @($FilePath) + $Arguments | ForEach-Object {
        if ([string]$_ -match '\s') { '"' + [string]$_ + '"' } else { [string]$_ }
    }
    Write-Host ("    " + ($display -join ' '))
    & $FilePath @Arguments | Out-Host
    $code = $LASTEXITCODE
    if ($null -eq $code) { $code = 0 }
    if ($code -ne 0) {
        throw "$Label 失败（退出码 $code）。"
    }
}

function Invoke-Git {
    param([string[]]$Arguments = @())
    return Invoke-Captured -FilePath 'git' -Arguments $Arguments
}

function Get-GitCheckedValue {
    param(
        [Parameter(Mandatory = $true)][string[]]$Arguments,
        [Parameter(Mandatory = $true)][string]$ErrorMessage
    )
    $result = Invoke-Git -Arguments $Arguments
    if ($result.ExitCode -ne 0 -or [string]::IsNullOrWhiteSpace($result.StdOut)) {
        $detail = ($result.StdErr + "`n" + $result.StdOut).Trim()
        throw ($ErrorMessage + $(if ($detail) { "：$detail" } else { '' }))
    }
    return $result.StdOut.Trim()
}

function Assert-TrackedTreeClean {
    $result = Invoke-Git -Arguments @('status', '--porcelain=v1', '--untracked-files=no')
    if ($result.ExitCode -ne 0) {
        throw "无法检查 git 状态：$($result.StdErr.Trim())"
    }
    if (-not [string]::IsNullOrWhiteSpace($result.StdOut)) {
        throw '构建或测试修改了受版本控制的文件（例如锁文件），拒绝继续发布。'
    }
}

function Get-ReleaseContext {
    Push-Location $script:RepoRoot
    try {
        $requiredFiles = @(
            'package.json',
            'package-lock.json',
            'src-tauri/Cargo.toml',
            'src-tauri/Cargo.lock',
            'src-tauri/tauri.conf.json',
            'AI.md',
            'LICENSE'
        )
        foreach ($relative in $requiredFiles) {
            $full = Join-Path $script:RepoRoot $relative
            if (-not (Test-Path -LiteralPath $full -PathType Leaf)) {
                throw "缺少发布所需文件：$relative"
            }
        }

        $package = Get-Content -LiteralPath (Join-Path $script:RepoRoot 'package.json') -Raw | ConvertFrom-Json
        $tauri = Get-Content -LiteralPath (Join-Path $script:RepoRoot 'src-tauri/tauri.conf.json') -Raw | ConvertFrom-Json
        $version = [string]$package.version
        if ([string]::IsNullOrWhiteSpace($version)) {
            throw 'package.json 缺少 version。'
        }
        if ([string]$tauri.version -ne $version) {
            throw "版本不一致：package.json=$version，tauri.conf.json=$($tauri.version)。"
        }

        $cargoVersion = ''
        $inPackage = $false
        foreach ($line in (Get-Content -LiteralPath (Join-Path $script:RepoRoot 'src-tauri/Cargo.toml'))) {
            if ($line -match '^\s*\[([^\]]+)\]\s*$') {
                $inPackage = ($Matches[1].Trim() -eq 'package')
                continue
            }
            if ($inPackage -and $line -match '^\s*version\s*=\s*"([^"]+)"') {
                $cargoVersion = $Matches[1]
                break
            }
        }
        if ([string]::IsNullOrWhiteSpace($cargoVersion) -or $cargoVersion -ne $version) {
            throw "版本不一致：package.json=$version，Cargo.toml=$cargoVersion。"
        }

        $tag = "v$version"
        if ($tag -notmatch '^v[0-9]+\.[0-9]+\.[0-9]+([-.][0-9A-Za-z0-9.-]+)?$') {
            throw "版本 tag 格式不合法：$tag（应类似 v1.2.6）。"
        }

        $status = Invoke-Git -Arguments @('status', '--porcelain=v1', '--untracked-files=all')
        if ($status.ExitCode -ne 0) {
            throw "无法检查 git 工作区：$($status.StdErr.Trim())"
        }
        if (-not [string]::IsNullOrWhiteSpace($status.StdOut)) {
            throw '工作区不干净：正式打包/发布必须在已提交的干净工作区执行（请先提交/清理改动）。'
        }

        $headCommit = (Get-GitCheckedValue -Arguments @('rev-parse', 'HEAD') -ErrorMessage '无法读取 HEAD').ToLowerInvariant()
        $tagRef = 'refs/tags/' + $tag + '^{commit}'
        $tagResult = Invoke-Git -Arguments @('rev-parse', '-q', '--verify', $tagRef)
        if ($tagResult.ExitCode -ne 0 -or [string]::IsNullOrWhiteSpace($tagResult.StdOut)) {
            throw "当前提交缺少版本 tag $tag；请先提交并创建精确匹配的 tag（v$version）。"
        }
        $tagCommit = $tagResult.StdOut.Trim().ToLowerInvariant()
        if ($tagCommit -ne $headCommit) {
            throw "HEAD ($headCommit) 与 tag $tag ($tagCommit) 不一致；请检出该 tag 对应的干净提交。"
        }

        return [pscustomobject]@{
            RepoRoot   = $script:RepoRoot
            Version    = $version
            Tag        = $tag
            HeadCommit = $headCommit
            Target     = $script:Target
        }
    }
    finally {
        Pop-Location
    }
}

function Resolve-OutputDirectory {
    param([Parameter(Mandatory = $true)][string]$Tag)
    if ([string]::IsNullOrWhiteSpace($OutputDir)) {
        return Join-Path (Join-Path (Join-Path $script:RepoRoot 'dist') 'windows-release') $Tag
    }
    $full = [System.IO.Path]::GetFullPath($OutputDir, $script:RepoRoot)
    $rootTrim = $script:RepoRoot.TrimEnd('\', '/')
    $fullTrim = $full.TrimEnd('\', '/')
    $gitDir = Join-Path $script:RepoRoot '.git'
    if ($fullTrim -eq $rootTrim -or $fullTrim.StartsWith($gitDir.TrimEnd('\', '/') + [System.IO.Path]::DirectorySeparatorChar, [System.StringComparison]::OrdinalIgnoreCase)) {
        throw "拒绝使用仓库根目录或 .git 作为产物目录：$OutputDir"
    }
    return $full
}

function Invoke-ReleaseTests {
    Invoke-Checked '安装锁定前端依赖（npm ci）' 'npm' @('ci', '--no-audit', '--no-fund')
    Invoke-Checked '运行 Node 测试' 'npm' @('test')
    Invoke-Checked '检查前端脚本语法' 'node' @('--check', 'public/app.js')
    Invoke-Checked '运行 Rust 测试（locked）' 'cargo' @('test', '--locked', '--manifest-path', 'src-tauri/Cargo.toml')
    Invoke-Checked '运行 Rust AI 示例测试（locked）' 'cargo' @('test', '--locked', '--manifest-path', 'src-tauri/Cargo.toml', '--example', 'offerrouter')
}

function Invoke-OptionalDailyTests {
    Invoke-Checked '运行 Node 测试' 'npm' @('test')
    Invoke-Checked '检查前端脚本语法' 'node' @('--check', 'public/app.js')
    Invoke-Checked '运行 Rust 测试（locked）' 'cargo' @('test', '--locked', '--manifest-path', 'src-tauri/Cargo.toml')
}

function Invoke-DailyMode {
    Push-Location $script:RepoRoot
    try {
        if (-not (Test-Path -LiteralPath (Join-Path $script:RepoRoot 'src-tauri/Cargo.toml') -PathType Leaf)) {
            throw '当前目录不是 OfferRouter 仓库（缺少 src-tauri/Cargo.toml）。'
        }
        Invoke-Checked '本机增量 debug 构建（cargo build --locked）' 'cargo' @('build', '--locked', '--manifest-path', 'src-tauri/Cargo.toml')
        if ($RunTests) {
            Invoke-OptionalDailyTests
        }
        Write-Host "本机增量构建完成，运行测试=$([bool]$RunTests)，未上传、未安装。"
    }
    finally {
        Pop-Location
    }
}

function Clear-OutputDirectoryForBuild {
    param(
        [Parameter(Mandatory = $true)]$Context,
        [Parameter(Mandatory = $true)][string]$Directory
    )
    if (Test-Path -LiteralPath $Directory) {
        if ((Get-Item -LiteralPath $Directory).Attributes -band [IO.FileAttributes]::ReparsePoint) {
            throw "产物目录不能是链接：$Directory"
        }
        $oldMeta = Join-Path $Directory $script:MetaFileName
        if (Test-Path -LiteralPath $oldMeta -PathType Leaf) {
            $previous = Get-Content -LiteralPath $oldMeta -Raw | ConvertFrom-Json
            if ($previous.tag -ne $Context.Tag) { throw "产物目录属于其他版本：$Directory" }
            $files = @(Get-StagedArtifacts -Directory $Directory)
            foreach ($file in $files) {
                if ($file.Sha256 -notin $previous.artifacts.sha256) { throw "发现未记录的文件：$($file.Name)" }
            }
            foreach ($file in $files) { Remove-Item -LiteralPath $file.Path -Force }
            Remove-Item -LiteralPath $oldMeta -Force
        } elseif (Get-ChildItem -LiteralPath $Directory -Force | Select-Object -First 1) {
            throw "请为新包指定空的 -OutputDir，已有文件已保留：$Directory"
        }
    }
    if (-not (Test-Path -LiteralPath $Directory)) {
        New-Item -ItemType Directory -Path $Directory -Force | Out-Null
    }
}

function New-ArtifactRecord {
    param(
        [Parameter(Mandatory = $true)][string]$Kind,
        [Parameter(Mandatory = $true)][string]$Path
    )
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) {
        throw "缺少打包产物：$Path"
    }
    $file = Get-Item -LiteralPath $Path
    if ([long]$file.Length -le 0) {
        throw "打包产物为空：$Path"
    }
    $hash = (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant()
    return [pscustomobject]@{
        Kind   = $Kind
        Name   = $file.Name
        Path   = $file.FullName
        Size   = [long]$file.Length
        Sha256 = $hash
    }
}

function Get-StagedArtifacts {
    param([Parameter(Mandatory = $true)][string]$Directory)

    $setup = @(Get-ChildItem -LiteralPath $Directory -File -ErrorAction SilentlyContinue | Where-Object { $_.Name -match '^OfferRouter_.*-setup\.exe$' })
    $msi = @(Get-ChildItem -LiteralPath $Directory -File -ErrorAction SilentlyContinue | Where-Object { $_.Name -match '^OfferRouter_.*\.msi$' })
    $portable = Join-Path $Directory $script:PortableName
    $aiTar = Join-Path $Directory $script:AiArchiveName

    if ($setup.Count -ne 1) { throw "NSIS 安装包数量异常（应为 1，实际 $($setup.Count)）：$Directory" }
    if ($msi.Count -ne 1) { throw "MSI 安装包数量异常（应为 1，实际 $($msi.Count)）：$Directory" }
    if (-not (Test-Path -LiteralPath $portable -PathType Leaf)) { throw "缺少便携版产物：$portable" }
    if (-not (Test-Path -LiteralPath $aiTar -PathType Leaf)) { throw "缺少 AI 压缩包：$aiTar" }

    return @(
        (New-ArtifactRecord -Kind 'setup' -Path $setup[0].FullName)
        (New-ArtifactRecord -Kind 'msi' -Path $msi[0].FullName)
        (New-ArtifactRecord -Kind 'portable' -Path $portable)
        (New-ArtifactRecord -Kind 'ai' -Path $aiTar)
    )
}

function Write-PackageMetadata {
    param(
        [Parameter(Mandatory = $true)]$Context,
        [Parameter(Mandatory = $true)][string]$Directory,
        [Parameter(Mandatory = $true)][object[]]$Artifacts
    )
    $metadata = [ordered]@{
        schema    = 1
        tag       = $Context.Tag
        version   = $Context.Version
        commit    = $Context.HeadCommit
        target    = $script:Target
        createdAt = [DateTime]::UtcNow.ToString('o')
        artifacts = @($Artifacts | ForEach-Object {
            [ordered]@{
                kind   = $_.Kind
                name   = $_.Name
                size   = $_.Size
                sha256 = $_.Sha256
            }
        })
    }
    $path = Join-Path $Directory $script:MetaFileName
    Set-Content -LiteralPath $path -Value ($metadata | ConvertTo-Json -Depth 8) -Encoding utf8
}

function Build-AndStagePackage {
    param(
        [Parameter(Mandatory = $true)]$Context,
        [Parameter(Mandatory = $true)][string]$Directory
    )

    Clear-OutputDirectoryForBuild -Context $Context -Directory $Directory
    $releaseBase = Join-Path $script:RepoRoot ("src-tauri/target/$($script:Target)/release")
    foreach ($sub in @('nsis', 'msi')) {
        $bundleDir = Join-Path (Join-Path $releaseBase 'bundle') $sub
        if (Test-Path -LiteralPath $bundleDir) {
            Remove-Item -LiteralPath $bundleDir -Recurse -Force
        }
    }

    Push-Location $script:RepoRoot
    try {
        # 签名保持原样：不绕过签名、不覆盖配置，也不打印签名相关环境变量。
        Invoke-Checked '本机打包 Tauri NSIS + MSI（保留签名设置）' 'npm' @('run', 'desktop:build', '--', '--target', $script:Target, '--bundles', 'nsis,msi')

        $nsisDir = Join-Path (Join-Path $releaseBase 'bundle') 'nsis'
        $msiDir = Join-Path (Join-Path $releaseBase 'bundle') 'msi'
        $setupFiles = @(Get-ChildItem -LiteralPath $nsisDir -Filter '*-setup.exe' -File -ErrorAction SilentlyContinue)
        $msiFiles = @(Get-ChildItem -LiteralPath $msiDir -Filter '*.msi' -File -ErrorAction SilentlyContinue)
        if ($setupFiles.Count -ne 1) { throw "Tauri NSIS 输出不完整：期望 1 个 *-setup.exe，实际 $($setupFiles.Count) 个。" }
        if ($msiFiles.Count -ne 1) { throw "Tauri MSI 输出不完整：期望 1 个 *.msi，实际 $($msiFiles.Count) 个。" }
        if ($setupFiles[0].Name -notmatch '^OfferRouter_.*-setup\.exe$') {
            throw "NSIS 安装包名称不兼容 release-manifest：$($setupFiles[0].Name)"
        }
        if ($msiFiles[0].Name -notmatch '^OfferRouter_.*\.msi$') {
            throw "MSI 安装包名称不兼容 release-manifest：$($msiFiles[0].Name)"
        }

        $portableSource = Join-Path $releaseBase 'boss-ai-router.exe'
        if (-not (Test-Path -LiteralPath $portableSource -PathType Leaf)) {
            throw "缺少 Windows 便携版可执行文件：$portableSource"
        }
        Copy-Item -LiteralPath $setupFiles[0].FullName -Destination (Join-Path $Directory $setupFiles[0].Name) -Force
        Copy-Item -LiteralPath $msiFiles[0].FullName -Destination (Join-Path $Directory $msiFiles[0].Name) -Force
        Copy-Item -LiteralPath $portableSource -Destination (Join-Path $Directory $script:PortableName) -Force

        Invoke-Checked '构建 AI CLI/MCP 示例（release --locked）' 'cargo' @('build', '--locked', '--manifest-path', 'src-tauri/Cargo.toml', '--release', '--target', $script:Target, '--example', 'offerrouter')
        $aiExeSource = Join-Path (Join-Path $releaseBase 'examples') 'offerrouter.exe'
        if (-not (Test-Path -LiteralPath $aiExeSource -PathType Leaf)) {
            throw "缺少 AI CLI/MCP 可执行文件：$aiExeSource"
        }

        $aiFolder = "OfferRouter-AI-$($script:Target)"
        $stageRoot = Join-Path ([System.IO.Path]::GetTempPath()) ('offerrouter-release-' + [guid]::NewGuid().ToString('N'))
        $stageDir = Join-Path $stageRoot $aiFolder
        $aiTarPath = Join-Path $Directory $script:AiArchiveName
        try {
            New-Item -ItemType Directory -Path $stageDir -Force | Out-Null
            Copy-Item -LiteralPath $aiExeSource -Destination (Join-Path $stageDir 'offerrouter.exe') -Force
            Copy-Item -LiteralPath (Join-Path $script:RepoRoot 'AI.md') -Destination (Join-Path $stageDir 'AI.md') -Force
            Copy-Item -LiteralPath (Join-Path $script:RepoRoot 'LICENSE') -Destination (Join-Path $stageDir 'LICENSE') -Force
            Invoke-Checked '运行 AI CLI/MCP E2E 测试（test-ai.mjs）' 'node' @('scripts/test-ai.mjs', (Join-Path $stageDir 'offerrouter.exe'))
            Invoke-Checked '打包 AI CLI/MCP 产物（tar.gz）' 'tar' @('-czf', $aiTarPath, '-C', $stageRoot, $aiFolder)
        }
        finally {
            if (Test-Path -LiteralPath $stageRoot) {
                Remove-Item -LiteralPath $stageRoot -Recurse -Force -ErrorAction SilentlyContinue
            }
        }

        $artifacts = @(Get-StagedArtifacts -Directory $Directory)
        Write-PackageMetadata -Context $Context -Directory $Directory -Artifacts $artifacts
        return [pscustomobject]@{
            Context   = $Context
            OutputDir = $Directory
            Artifacts = $artifacts
            Reused    = $false
        }
    }
    finally {
        Pop-Location
    }
}

function Get-ReusablePackage {
    param(
        [Parameter(Mandatory = $true)]$Context,
        [Parameter(Mandatory = $true)][string]$Directory
    )
    $metaPath = Join-Path $Directory $script:MetaFileName
    if (-not (Test-Path -LiteralPath $metaPath -PathType Leaf)) { return $null }
    try {
        $meta = Get-Content -LiteralPath $metaPath -Raw | ConvertFrom-Json
    }
    catch {
        return $null
    }
    if ($null -eq $meta) { return $null }
    if ([int]$meta.schema -ne 1 -or
        [string]$meta.tag -ne $Context.Tag -or
        [string]$meta.version -ne $Context.Version -or
        [string]$meta.commit -ne $Context.HeadCommit -or
        [string]$meta.target -ne $script:Target) {
        return $null
    }
    $records = @($meta.artifacts)
    if ($records.Count -ne 4) { return $null }
    $kinds = @($records | ForEach-Object { [string]$_.kind } | Sort-Object -Unique)
    if (($kinds -join ',') -ne 'ai,msi,portable,setup') { return $null }

    $validated = @()
    foreach ($record in $records) {
        $kind = [string]$record.kind
        $name = [string]$record.name
        if ([string]::IsNullOrWhiteSpace($name) -or [System.IO.Path]::GetFileName($name) -ne $name) { return $null }
        if ($kind -eq 'portable' -and $name -ne $script:PortableName) { return $null }
        if ($kind -eq 'ai' -and $name -ne $script:AiArchiveName) { return $null }
        if ($kind -eq 'setup' -and $name -notmatch '^OfferRouter_.*-setup\.exe$') { return $null }
        if ($kind -eq 'msi' -and $name -notmatch '^OfferRouter_.*\.msi$') { return $null }
        $path = Join-Path $Directory $name
        if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { return $null }
        $file = Get-Item -LiteralPath $path
        if ([long]$file.Length -le 0 -or [long]$file.Length -ne [long]$record.size) { return $null }
        $hash = (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash.ToLowerInvariant()
        if ($hash -ne [string]$record.sha256) { return $null }
        $validated += [pscustomobject]@{
            Kind   = $kind
            Name   = $name
            Path   = $file.FullName
            Size   = [long]$file.Length
            Sha256 = $hash
        }
    }

    $ordered = @($validated | Sort-Object -Property @{ Expression = {
        switch ($_.Kind) {
            'setup' { 0 }
            'msi' { 1 }
            'portable' { 2 }
            'ai' { 3 }
            default { 99 }
        }
    } })
    return [pscustomobject]@{
        Context   = $Context
        OutputDir = $Directory
        Artifacts = $ordered
        Reused    = $true
    }
}

function Invoke-FormalRun {
    $context = Get-ReleaseContext
    $outputDirectory = Resolve-OutputDirectory -Tag $context.Tag
    Write-Host "正式版本：$($context.Tag)（commit $($context.HeadCommit)）"
    Write-Host "本机产物目录：$outputDirectory"

    Invoke-ReleaseTests

    $package = $null
    if ($Mode -eq 'Publish') {
        $package = Get-ReusablePackage -Context $context -Directory $outputDirectory
        if ($null -ne $package) {
            Write-Host '发现同一干净 tag/commit 的本机打包产物，已通过哈希校验，直接复用（不重新打包）。'
        }
    }
    if ($null -eq $package) {
        $package = Build-AndStagePackage -Context $context -Directory $outputDirectory
    }

    Assert-TrackedTreeClean
    return [pscustomobject]@{
        Context = $context
        Package = $package
    }
}

function Get-GitHubToken {
    $ghToken = [Environment]::GetEnvironmentVariable('GH_TOKEN')
    if (-not [string]::IsNullOrWhiteSpace($ghToken)) {
        return $ghToken.Trim()
    }
    $githubToken = [Environment]::GetEnvironmentVariable('GITHUB_TOKEN')
    if (-not [string]::IsNullOrWhiteSpace($githubToken)) {
        return $githubToken.Trim()
    }
    $result = Invoke-Captured -FilePath 'gh' -Arguments @('auth', 'token', '--hostname', 'github.com')
    if ($result.ExitCode -ne 0 -or [string]::IsNullOrWhiteSpace($result.StdOut)) {
        throw '未检测到可用 GitHub 凭据：请先执行 gh auth login，或在进程环境中设置 GH_TOKEN；脚本不会打印或保存 token。'
    }
    return $result.StdOut.Trim()
}

function Get-RepoSlug {
    $fromEnv = [Environment]::GetEnvironmentVariable('GITHUB_REPOSITORY')
    if ($fromEnv -match '^[^/\s]+/[^/\s]+$') {
        return $fromEnv
    }
    $remote = Invoke-Git -Arguments @('remote', 'get-url', 'origin')
    if ($remote.ExitCode -eq 0) {
        $url = $remote.StdOut.Trim()
        $slug = $null
        if ($url -match '^(?:https?|ssh)://(?:[^@/]+@)?[^/]+/(.+)$') {
            $slug = $Matches[1]
        }
        elseif ($url -match '^[^@]+@[^:]+:(.+)$') {
            $slug = $Matches[1]
        }
        if ($slug) {
            $slug = $slug.Trim('/')
            if ($slug.EndsWith('.git')) { $slug = $slug.Substring(0, $slug.Length - 4) }
            $slug = $slug.Trim('/')
            if ($slug -match '^[^/\s]+/[^/\s]+$') {
                return $slug
            }
        }
    }
    $fallback = Invoke-Gh -Arguments @('repo', 'view', '--json', 'nameWithOwner', '--jq', '.nameWithOwner')
    $value = $fallback.StdOut.Trim()
    if ($value -notmatch '^[^/\s]+/[^/\s]+$') {
        throw '无法确定 GitHub 仓库（owner/repo）；请检查 origin remote。'
    }
    return $value
}

function Invoke-Gh {
    param(
        [Parameter(Mandatory = $true)][string[]]$Arguments,
        [switch]$AllowFailure
    )
    $result = Invoke-Captured -FilePath 'gh' -Arguments $Arguments
    if (-not $AllowFailure -and $result.ExitCode -ne 0) {
        $detail = ($result.StdErr + "`n" + $result.StdOut).Trim()
        throw ("gh $($Arguments -join ' ') 失败（退出码 $($result.ExitCode)）" + $(if ($detail) { "：$detail" } else { '' }))
    }
    return $result
}

function Invoke-GhJson {
    param([Parameter(Mandatory = $true)][string[]]$Arguments)
    $result = Invoke-Gh -Arguments $Arguments
    try {
        return ($result.StdOut | ConvertFrom-Json -Depth 100)
    }
    catch {
        throw "gh 返回的不是有效 JSON：$($Arguments -join ' ')"
    }
}

function Assert-RemoteTagPushed {
    param(
        [Parameter(Mandatory = $true)]$Context,
        [Parameter(Mandatory = $true)][string]$Repo
    )
    $localResult = Invoke-Git -Arguments @('rev-parse', ($Context.Tag + '^{commit}'))
    if ($localResult.ExitCode -ne 0 -or [string]::IsNullOrWhiteSpace($localResult.StdOut)) {
        throw "无法解析本地 tag $($Context.Tag) 的提交。"
    }
    $localCommit = $localResult.StdOut.Trim().ToLowerInvariant()
    $remoteTagRef = 'refs/tags/' + $Context.Tag
    $remoteResult = Invoke-Git -Arguments @('ls-remote', '--tags', 'origin', $remoteTagRef, ($remoteTagRef + '^{}'))
    if ($remoteResult.ExitCode -ne 0) {
        throw "无法查询远程 tag（请确认 origin 可访问且已推送 $($Context.Tag)）：$($remoteResult.StdErr.Trim())"
    }
    $direct = $null
    $peeled = $null
    foreach ($line in ($remoteResult.StdOut -split "`r?`n")) {
        if ($line -match '^([0-9a-fA-F]{40})\s+(\S+)$') {
            $sha = $Matches[1].ToLowerInvariant()
            $ref = $Matches[2]
            if ($ref -eq ($remoteTagRef + '^{}')) { $peeled = $sha }
            elseif ($ref -eq $remoteTagRef) { $direct = $sha }
        }
    }
    $remoteCommit = if ($peeled) { $peeled } elseif ($direct) { $direct } else { $null }
    if (-not $remoteCommit) {
        throw "远程仓库尚未推送 tag $($Context.Tag)；请先推送该 tag 并等待远程 test 通过。"
    }
    if ($remoteCommit -ne $localCommit -or $remoteCommit -ne $Context.HeadCommit) {
        throw "远程 tag $($Context.Tag) ($remoteCommit) 与本地 tag/HEAD ($localCommit) 不一致，拒绝发布。"
    }
    Write-Host "远程 tag 检查通过：$($Context.Tag) -> $remoteCommit（repo $Repo）。"
}

function Assert-RemoteTestPassed {
    param(
        [Parameter(Mandatory = $true)]$Context,
        [Parameter(Mandatory = $true)][string]$Repo
    )
    $json = Invoke-GhJson -Arguments @(
        'run', 'list',
        '--repo', $Repo,
        '--workflow', 'release.yml',
        '--commit', $Context.HeadCommit,
        '--limit', '30',
        '--json', 'databaseId,workflowName,event,headBranch,headSha,status,conclusion,createdAt,displayTitle'
    )
    $runs = @($json | Where-Object {
        if ($null -eq $_) { return $false }
        $headSha = [string]$_.headSha
        $headBranch = [string]$_.headBranch
        $event = [string]$_.event
        if ($headSha -ne $Context.HeadCommit) { return $false }
        if (-not [string]::IsNullOrWhiteSpace($headBranch)) {
            if ($headBranch -ne $Context.Tag) { return $false }
        }
        elseif ($event -ne 'push') {
            return $false
        }
        if (-not [string]::IsNullOrWhiteSpace($event) -and $event -notin @('push', 'workflow_dispatch')) { return $false }
        return $true
    })
    if ($runs.Count -eq 0) {
        throw "未找到 tag $($Context.Tag) 对应的远程 release workflow 运行；请先推送 tag 并等待远程 test job 通过。"
    }
    $latestRun = $runs | Sort-Object -Property @(
        @{ Expression = { [string]$_.createdAt }; Descending = $true }
        @{ Expression = { try { [long]$_.databaseId } catch { 0 } }; Descending = $true }
    ) | Select-Object -First 1
    $runId = [string]$latestRun.databaseId
    if ([string]::IsNullOrWhiteSpace($runId)) {
        throw '远程 workflow 运行缺少 databaseId，无法检查 test job。'
    }
    $view = Invoke-GhJson -Arguments @(
        'run', 'view', $runId,
        '--repo', $Repo,
        '--json', 'status,conclusion,headSha,headBranch,event,jobs,url'
    )
    if (-not [string]::IsNullOrWhiteSpace([string]$view.headSha) -and [string]$view.headSha -ne $Context.HeadCommit) {
        throw "远程 workflow run $runId 的提交与 tag $($Context.Tag) 不一致，拒绝发布。"
    }
    $testJobs = @(@($view.jobs) | Where-Object {
        $null -ne $_ -and [string]$_.name -match '(?i)(^|[\s/])test($|[\s/])'
    })
    if ($testJobs.Count -eq 0) {
        throw "远程 tag $($Context.Tag) 的 test job 尚未产出或未通过（run $runId，status=$($view.status)）。"
    }
    foreach ($job in $testJobs) {
        $conclusion = [string]$job.conclusion
        if ($conclusion -ne 'success') {
            throw "远程 tag $($Context.Tag) 的测试未通过：$($job.name) = $conclusion（run $runId）。"
        }
    }
    Write-Host "远程 tag 测试检查通过：$(($testJobs | ForEach-Object { [string]$_.name }) -join ', ') 均 success（run $runId）。"
}

function Get-RemoteRelease {
    param(
        [Parameter(Mandatory = $true)][string]$Tag,
        [Parameter(Mandatory = $true)][string]$Repo,
        [switch]$AllowMissing
    )
    $result = Invoke-Gh -Arguments @('release', 'view', $Tag, '--repo', $Repo, '--json', 'tagName,isDraft,publishedAt,assets,url,name') -AllowFailure
    if ($result.ExitCode -ne 0) {
        $detail = ($result.StdErr + "`n" + $result.StdOut).Trim()
        if ($AllowMissing -and ([string]::IsNullOrWhiteSpace($detail) -or $detail -match '(?i)not found|404|no release')) {
            return $null
        }
        throw "读取 GitHub Release $Tag 失败：$detail"
    }
    if ([string]::IsNullOrWhiteSpace($result.StdOut)) {
        throw "读取 GitHub Release $Tag 返回空结果。"
    }
    $release = $result.StdOut | ConvertFrom-Json -Depth 100
    if ([string]$release.tagName -ne $Tag) {
        throw "GitHub Release tag 不匹配：期望 $Tag，实际 $($release.tagName)。"
    }
    return $release
}

function Get-RemoteAssetByName {
    param($Release, [string]$Name)
    foreach ($asset in @($Release.assets)) {
        if ($null -ne $asset -and [string]$asset.name -eq $Name) {
            return $asset
        }
    }
    return $null
}

function Assert-RemoteAssetMatches {
    param(
        [Parameter(Mandatory = $true)]$Asset,
        [Parameter(Mandatory = $true)]$Artifact,
        [Parameter(Mandatory = $true)][string]$Tag,
        [Parameter(Mandatory = $true)][string]$Repo,
        [switch]$SkipDownload
    )
    if ($null -ne $Asset.size -and [long]$Asset.size -ne [long]$Artifact.Size) {
        throw "远程已存在同名但大小不同的资产 $($Artifact.Name)，拒绝覆盖已有资产。"
    }
    $digest = [string]$Asset.digest
    if ($digest -match '^sha256:([0-9a-fA-F]{64})$') {
        if ($Matches[1].ToLowerInvariant() -ne $Artifact.Sha256) {
            throw "远程已存在同名但内容不同的资产 $($Artifact.Name)，拒绝覆盖已有资产。"
        }
        return
    }
    if ($SkipDownload) {
        return
    }

    $tempDir = Join-Path ([System.IO.Path]::GetTempPath()) ('offerrouter-verify-' + [guid]::NewGuid().ToString('N'))
    try {
        New-Item -ItemType Directory -Path $tempDir -Force | Out-Null
        $download = Invoke-Gh -Arguments @('release', 'download', $Tag, '--repo', $Repo, '--pattern', $Artifact.Name, '--dir', $tempDir) -AllowFailure
        $downloaded = Join-Path $tempDir $Artifact.Name
        if ($download.ExitCode -ne 0 -or -not (Test-Path -LiteralPath $downloaded -PathType Leaf)) {
            $detail = ($download.StdErr + "`n" + $download.StdOut).Trim()
            throw "无法校验远程同名资产 $($Artifact.Name) 的 SHA-256，拒绝覆盖已有资产。$detail"
        }
        $remoteHash = (Get-FileHash -LiteralPath $downloaded -Algorithm SHA256).Hash.ToLowerInvariant()
        if ($remoteHash -ne $Artifact.Sha256) {
            throw "远程已存在同名但内容不同的资产 $($Artifact.Name)，拒绝覆盖已有资产。"
        }
    }
    finally {
        if (Test-Path -LiteralPath $tempDir) {
            Remove-Item -LiteralPath $tempDir -Recurse -Force -ErrorAction SilentlyContinue
        }
    }
}

function Get-LatestFlagValue {
    param(
        [Parameter(Mandatory = $true)][string]$Tag,
        [Parameter(Mandatory = $true)][string]$Repo
    )
    $releases = Invoke-GhJson -Arguments @('release', 'list', '--repo', $Repo, '--exclude-drafts', '--limit', '100', '--json', 'tagName,isLatest')
    $latest = $null
    foreach ($release in @($releases)) {
        if ($null -ne $release -and [bool]$release.isLatest) {
            $latest = [string]$release.tagName
            break
        }
    }
    if ([string]::IsNullOrWhiteSpace($latest)) {
        return 'true'
    }
    $cmp = Invoke-Captured -FilePath 'node' -Arguments @('scripts/release-manifest.mjs', 'version-lt', $Tag, $latest)
    if ($cmp.ExitCode -eq 0) {
        return 'false'
    }
    return 'true'
}

function Invoke-ManifestRefresh {
    param(
        [Parameter(Mandatory = $true)][string]$Tag,
        [Parameter(Mandatory = $true)][string]$Repo,
        [Parameter(Mandatory = $true)][string]$Token
    )
    $previousGhToken = [Environment]::GetEnvironmentVariable('GH_TOKEN')
    Push-Location $script:RepoRoot
    try {
        [Environment]::SetEnvironmentVariable('GH_TOKEN', $Token)
        Invoke-Checked '刷新该 tag 的 latest.json（仅 platform=windows）' 'node' @(
            'scripts/release-manifest.mjs', 'refresh',
            '--tag', $Tag,
            '--repo', $Repo,
            '--platform', 'windows'
        )
    }
    finally {
        [Environment]::SetEnvironmentVariable('GH_TOKEN', $previousGhToken)
        Pop-Location
    }
}

function Invoke-Publish {
    param(
        [Parameter(Mandatory = $true)]$Context,
        [Parameter(Mandatory = $true)]$Package,
        [Parameter(Mandatory = $true)][string]$Repo,
        [Parameter(Mandatory = $true)][string]$Token
    )
    $tag = $Context.Tag

    Assert-RemoteTagPushed -Context $Context -Repo $Repo
    Assert-RemoteTestPassed -Context $Context -Repo $Repo

    $release = Get-RemoteRelease -Tag $tag -Repo $Repo -AllowMissing
    if ($null -eq $release) {
        Write-Host "未发现 Release $tag，创建首发 draft（不会提前暴露不完整产物）。"
        $create = Invoke-Gh -Arguments @(
            'release', 'create', $tag,
            '--repo', $Repo,
            '--verify-tag',
            '--draft',
            '--title', "OfferRouter $tag",
            '--notes', "OfferRouter $tag"
        ) -AllowFailure
        if ($create.ExitCode -ne 0) {
            $release = Get-RemoteRelease -Tag $tag -Repo $Repo -AllowMissing
            if ($null -eq $release) {
                $detail = ($create.StdErr + "`n" + $create.StdOut).Trim()
                throw "创建 draft Release $tag 失败：$detail"
            }
        }
        else {
            $release = Get-RemoteRelease -Tag $tag -Repo $Repo
        }
    }

    $missing = @()
    $verifiedNames = @{}
    foreach ($artifact in $Package.Artifacts) {
        $existing = Get-RemoteAssetByName -Release $release -Name $artifact.Name
        if ($null -eq $existing) {
            $missing += $artifact
        }
        else {
            Assert-RemoteAssetMatches -Asset $existing -Artifact $artifact -Tag $tag -Repo $Repo
            $verifiedNames[$artifact.Name] = $true
        }
    }

    if ($missing.Count -gt 0) {
        Write-Host ("上传本机缺失产物（不覆盖已有资产）：" + (($missing | ForEach-Object { $_.Name }) -join ', '))
        $uploadArgs = @('release', 'upload', $tag) + @($missing | ForEach-Object { $_.Path }) + @('--repo', $Repo)
        $upload = Invoke-Gh -Arguments $uploadArgs
        if (-not [string]::IsNullOrWhiteSpace($upload.StdOut.Trim())) {
            Write-Host $upload.StdOut.Trim()
        }
    }
    else {
        Write-Host '远程已有同名且内容一致的四件产物，跳过上传（不覆盖已有资产）。'
    }

    $release = Get-RemoteRelease -Tag $tag -Repo $Repo
    foreach ($artifact in $Package.Artifacts) {
        $remoteAsset = Get-RemoteAssetByName -Release $release -Name $artifact.Name
        if ($null -eq $remoteAsset) {
            throw "上传后 Release $tag 仍缺少产物 $($artifact.Name)。"
        }
        if ($verifiedNames.ContainsKey($artifact.Name)) {
            Assert-RemoteAssetMatches -Asset $remoteAsset -Artifact $artifact -Tag $tag -Repo $Repo -SkipDownload
        }
        else {
            Assert-RemoteAssetMatches -Asset $remoteAsset -Artifact $artifact -Tag $tag -Repo $Repo
        }
    }

    if ([bool]$release.isDraft) {
        $latestValue = Get-LatestFlagValue -Tag $tag -Repo $Repo
        Write-Host "四件本机产物已齐全并校验，发布 draft Release $tag（latest=$latestValue）。"
        $edit = Invoke-Gh -Arguments @('release', 'edit', $tag, '--repo', $Repo, '--draft=false', "--latest=$latestValue")
        if (-not [string]::IsNullOrWhiteSpace($edit.StdOut.Trim())) {
            Write-Host $edit.StdOut.Trim()
        }
        $release = Get-RemoteRelease -Tag $tag -Repo $Repo
        if ([bool]$release.isDraft) {
            throw "Release $tag 仍为 draft；拒绝刷新 latest.json。"
        }
    }

    Invoke-ManifestRefresh -Tag $tag -Repo $Repo -Token $Token

    $finalRelease = Get-RemoteRelease -Tag $tag -Repo $Repo
    if ([bool]$finalRelease.isDraft) {
        throw "Release $tag 在刷新 manifest 后仍为 draft。"
    }
    Write-Host "发布完成：OfferRouter $tag；四件本机产物已校验并上传，latest.json 已刷新。"
    if ($finalRelease.url) {
        Write-Host "Release: $($finalRelease.url)"
    }
}

function Invoke-FormalMode {
    $prepared = Invoke-FormalRun
    $package = $prepared.Package

    Write-Host ''
    Write-Host "本机四件完整产物（$($package.OutputDir)）："
    foreach ($artifact in $package.Artifacts) {
        Write-Host ("  - {0}  {1} bytes  sha256={2}" -f $artifact.Name, $artifact.Size, $artifact.Sha256)
    }

    if ($Mode -eq 'Package') {
        Write-Host 'Package 模式完成：仅本机打包并输出至独立目录，未上传、未发布。'
        return
    }

    $context = $prepared.Context
    $token = Get-GitHubToken
    $script:SecretToken = $token
    $repo = Get-RepoSlug
    Invoke-Publish -Context $context -Package $package -Repo $repo -Token $token
}

Assert-WindowsHost
Set-Location $script:RepoRoot

if ($Mode -eq 'Daily') {
    Invoke-DailyMode
    exit 0
}

Invoke-FormalMode
