#requires -Version 7.0
[CmdletBinding()]
param(
    [ValidateSet('Release', 'Main')][string]$Channel = 'Release',
    [string]$ToolRoot,
    [switch]$OpenOutput
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)

function Invoke-UpdateGit {
    param([string]$Directory, [string[]]$GitArgs, [hashtable]$Environment = @{}, [switch]$AllowFailure)
    $info = [Diagnostics.ProcessStartInfo]::new('git')
    $info.UseShellExecute = $false
    $info.CreateNoWindow = $true
    $info.RedirectStandardOutput = $true
    $info.RedirectStandardError = $true
    foreach ($argument in @('-C', $Directory) + $GitArgs) { $info.ArgumentList.Add($argument) }
    foreach ($key in $Environment.Keys) { $info.Environment[$key] = $Environment[$key] }
    $process = [Diagnostics.Process]::new()
    $process.StartInfo = $info
    try {
        [void]$process.Start()
        $stdout = $process.StandardOutput.ReadToEndAsync()
        $stderr = $process.StandardError.ReadToEndAsync()
        $process.WaitForExit()
        $result = [pscustomobject]@{ ExitCode = $process.ExitCode; Output = $stdout.Result.Trim(); Error = $stderr.Result.Trim() }
        if (-not $AllowFailure -and $result.ExitCode -ne 0) {
            throw "git $($GitArgs[0]) 失败 ($($result.ExitCode)): $($result.Error)"
        }
        return $result
    } finally { $process.Dispose() }
}

function Select-UpdateRelease {
    param([object[]]$Releases)
    # GitHub 的 latest 标记可能落后；从发布列表选择版本号最高的正式版。
    $stable = @($Releases | Where-Object {
        $_.draft -eq $false -and $_.prerelease -eq $false -and $_.published_at -and
        $_.tag_name -cmatch '^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$'
    } | Sort-Object { [version]($_.tag_name -creplace '^v', '') } -Descending)
    if ($stable.Count -eq 0) { throw '发布列表中未找到正式版本' }
    return $stable[0]
}

function Get-UpdateDefaultRef {
    param([string]$Source, [string]$Upstream)
    $remote = (Invoke-UpdateGit $Source @('ls-remote', '--symref', $Upstream, 'HEAD')).Output
    $match = [regex]::Match($remote, '(?m)^ref: (refs/heads/[^\s]+)\s+HEAD\r?$')
    if (-not $match.Success) { throw '无法确定上游默认分支' }
    return $match.Groups[1].Value
}

function Invoke-UpdateCommand {
    param([string]$Program, [string[]]$Arguments)
    Write-Host "> $Program $($Arguments -join ' ')"
    & $Program @Arguments 2>&1 | ForEach-Object { Write-Host "$_" }
    if ($LASTEXITCODE -ne 0) { throw "$Program 失败，退出码 $LASTEXITCODE" }
}

function Assert-UpdateChildPath {
    param([string]$Path, [string]$Parent)
    $root = (Resolve-Path -LiteralPath $Parent).Path.TrimEnd('\', '/')
    $full = [IO.Path]::GetFullPath($Path)
    if (-not $full.StartsWith($root + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)) {
        throw "拒绝操作预期目录以外的路径: $full"
    }
    $probe = $full
    while ($probe -and $probe -ne $root) {
        if (Test-Path -LiteralPath $probe) {
            if ((Get-Item -LiteralPath $probe -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) {
                throw "构建缓存路径不允许为符号链接或 junction: $probe"
            }
        }
        $probe = [IO.Path]::GetDirectoryName($probe)
    }
    return $full
}

function Initialize-UpdateCheckout {
    param([string]$Source, [string]$Cache)
    $sourceRoot = (Resolve-Path -LiteralPath $Source).Path
    $checkout = Assert-UpdateChildPath (Join-Path $Cache 'checkout') $Cache
    $marker = Join-Path $Cache 'owner.json'
    if (Test-Path -LiteralPath $checkout) {
        if (-not (Test-Path -LiteralPath $marker)) { throw "缓存目录未经本脚本创建，拒绝重置: $checkout" }
        $owner = Get-Content -LiteralPath $marker -Raw | ConvertFrom-Json
        if ($owner.Source -ne $sourceRoot) { throw "缓存属于其他源码目录: $($owner.Source)" }
        $actual = (Invoke-UpdateGit $checkout @('rev-parse', '--show-toplevel')).Output
        if ([IO.Path]::GetFullPath($actual) -ne $checkout) { throw '构建仓库边界不匹配' }
    } else {
        Invoke-UpdateGit $Cache @('clone', '--no-checkout', '--no-hardlinks', '--', $sourceRoot, $checkout) | Out-Null
        @{ Source = $sourceRoot } | ConvertTo-Json | Set-Content -LiteralPath $marker
    }
    return $checkout
}

function Get-UpdateSourceBase {
    param([string]$Source)
    $manifest = Join-Path $Source 'scripts/local-source-base.json'
    if (-not (Test-Path -LiteralPath $manifest)) { return $null }
    $null = Assert-UpdateChildPath $manifest $Source
    $base = Get-Content -LiteralPath $manifest -Raw | ConvertFrom-Json
    if ($base.version -ne 1 -or $base.commit -cnotmatch '^[0-9a-f]{40}$' -or @($base.paths).Count -eq 0) {
        throw '本地源码基线格式无效'
    }
    $seen = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
    $paths = @($base.paths)
    if ($null -ne $base.removedPaths) { $paths += @($base.removedPaths) }
    foreach ($path in $paths) {
        if ($path -isnot [string] -or [IO.Path]::IsPathRooted($path) -or $path.Contains('\') -or
            @($path.Split('/') | Where-Object { $_ -in @('', '.', '..', '.git') }).Count -gt 0 -or -not $seen.Add($path)) {
            throw '本地源码基线包含无效或重复路径'
        }
        $null = Assert-UpdateChildPath (Join-Path $Source $path) $Source
    }
    return $base
}

function New-UpdateSnapshot {
    param([string]$Source, [string]$BaseCommit, [string]$RunDirectory)
    # 单独的 Git index 捕获本地提交、暂存、未暂存和未忽略的新文件；不改用户 index。
    $head = (Invoke-UpdateGit $Source @('rev-parse', 'HEAD')).Output
    $index = Join-Path $RunDirectory 'snapshot.index'
    $patch = Join-Path $RunDirectory 'local-changes.patch'
    if (Test-Path -LiteralPath $index) { throw '快照目录已使用，请重新运行' }
    $snapshotEnv = @{ GIT_INDEX_FILE = $index }
    Invoke-UpdateGit $Source @('read-tree', 'HEAD') $snapshotEnv | Out-Null
    $sourceBase = Get-UpdateSourceBase $Source
    if ($sourceBase -and (Invoke-UpdateGit $Source @('config','--bool','--get','core.filemode') -AllowFailure).Output -eq 'false') {
        # 在 Windows 上，新同步的上游脚本尚未进入原分支，git add 无法从磁盘恢复其可执行位。
        $newFiles = (Invoke-UpdateGit $Source @('diff','--raw','--no-abbrev','--no-renames','--diff-filter=A','-z',$head,$sourceBase.commit)).Output.Split([char]0)
        for ($i = 0; $i + 1 -lt $newFiles.Count; $i += 2) {
            if ($newFiles[$i] -notmatch '^:000000 100755 [0-9a-f]+ ([0-9a-f]+) A$') { continue }
            $mode = '100755'
            $blob = $Matches[1]
            $path = $newFiles[$i + 1]
            if ($sourceBase.paths -cnotcontains $path) { continue }
            $staged = (Invoke-UpdateGit $Source @('--literal-pathspecs','ls-files','--stage','--',$path)).Output
            if ($staged -match '^(\d{6}) ([0-9a-f]+) 0\t') {
                $mode = $Matches[1]
                $blob = $Matches[2]
            }
            Invoke-UpdateGit $Source @('update-index','--add','--cacheinfo',"$mode,$blob,$path") $snapshotEnv | Out-Null
        }
    }
    Invoke-UpdateGit $Source @('add', '-A', '--', '.') $snapshotEnv | Out-Null
    $baseTree = $BaseCommit
    if ($sourceBase) {
        # 只为已经同步过新版源码的文件指定其真实基线，不改用户 HEAD 或 index。
        $baseEnv = @{ GIT_INDEX_FILE = (Join-Path $RunDirectory 'base.index') }
        Invoke-UpdateGit $Source @('read-tree', $BaseCommit) $baseEnv | Out-Null
        foreach ($path in $sourceBase.paths) {
            if ((Invoke-UpdateGit $Source @('cat-file', '-t', "$($sourceBase.commit):$path")).Output -ne 'blob') {
                throw "本地源码基线不是普通文件: $path"
            }
        }
        Invoke-UpdateGit $Source (@('restore', '--staged', "--source=$($sourceBase.commit)", '--') + @($sourceBase.paths)) $baseEnv | Out-Null
        if ($sourceBase.removedPaths) {
            $removed = @($sourceBase.removedPaths)
            $existing = Invoke-UpdateGit $Source (@('--literal-pathspecs','ls-tree','--name-only',$sourceBase.commit,'--') + $removed)
            if ($existing.Output) { throw "本地源码基线误将现有文件列为已删除: $($existing.Output)" }
            Invoke-UpdateGit $Source (@('update-index','--force-remove','--') + $removed) $baseEnv | Out-Null
        }
        $baseTree = (Invoke-UpdateGit $Source @('write-tree') $baseEnv).Output
        $sourceBase | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath (Join-Path $RunDirectory 'source-base.json')
    }
    Invoke-UpdateGit $Source @('diff', '--cached', '--binary', '--full-index', "--output=$patch", $baseTree, '--', '.') $snapshotEnv | Out-Null
    if ((Invoke-UpdateGit $Source @('rev-parse', 'HEAD')).Output -ne $head) { throw '生成快照时 HEAD 发生变化，请停止其他 Git 操作后重试' }
    return $patch
}

function Set-UpdateSource {
    param([string]$Source, [string]$Cache, [string]$UpstreamCommit, [string]$RunDirectory)
    $checkout = Initialize-UpdateCheckout $Source $Cache
    Invoke-UpdateGit $checkout @('fetch', '--no-tags', $Source, 'HEAD') | Out-Null
    $sourceHead = (Invoke-UpdateGit $checkout @('rev-parse', 'FETCH_HEAD')).Output
    $base = (Invoke-UpdateGit $checkout @('merge-base', $sourceHead, $UpstreamCommit)).Output
    $sourceBase = Get-UpdateSourceBase $Source
    if ($sourceBase) {
        $ancestor = Invoke-UpdateGit $checkout @('merge-base', '--is-ancestor', $sourceBase.commit, $UpstreamCommit) -AllowFailure
        if ($ancestor.ExitCode -ne 0) { throw '所选上游不包含本地源码基线，已停止更新' }
        # 仅补齐 Git 对象，保持原仓库分支、暂存区和 FETCH_HEAD 不变。
        Invoke-UpdateGit $Source @('fetch', '--no-tags', '--no-write-fetch-head', $checkout, $sourceBase.commit) | Out-Null
    }
    $patch = New-UpdateSnapshot $Source $base $RunDirectory
    # 仅重置带 owner 标记的私有 checkout。原始工作区从不 checkout/reset/stash。
    Invoke-UpdateGit $checkout @('reset', '--hard', $UpstreamCommit) | Out-Null
    $patchState = 'empty'
    if ((Get-Item -LiteralPath $patch).Length -gt 0) {
        $reverse = Invoke-UpdateGit $checkout @('apply', '--reverse', '--check', $patch) -AllowFailure
        if ($reverse.ExitCode -eq 0) {
            $patchState = 'already-integrated'
        } else {
            $apply = Invoke-UpdateGit $checkout @('apply', '--3way', '--index', $patch) -AllowFailure
            if ($apply.ExitCode -ne 0) {
                $conflicts = (Invoke-UpdateGit $checkout @('diff', '--name-only', '--diff-filter=U')).Output
                throw "本地修复与上游更新冲突，已停止编译。原工作区及上次产物保留。冲突文件: $conflicts`n$($apply.Error)`n备份: $patch"
            }
            $patchState = 'applied'
        }
    }
    return [pscustomobject]@{
        Checkout = $checkout; SourceHead = $sourceHead; BaseCommit = $base
        UpstreamCommit = $UpstreamCommit; Patch = $patch; PatchState = $patchState
        SourceBaseCommit = if ($sourceBase) { $sourceBase.commit } else { $null }
    }
}

function Test-UpdateExecutable {
    param([string]$Checkout, [string]$RunDirectory)
    # 仅运行退出后不启动桌面的内部助手。未来上游移除此契约时停止，避免误启桌面。
    $errorSource = Get-Content -LiteralPath (Join-Path $Checkout 'backend\src\error_log.rs') -Raw
    $mainSource = Get-Content -LiteralPath (Join-Path $Checkout 'backend\src\main.rs') -Raw
    if (-not $errorSource.Contains('--codey-record-error') -or -not $mainSource.Contains('run_error_log_helper_if_requested')) {
        throw '上游已更改启动自检接口，需要更新脚本后再交付产物'
    }
    if (-not ('CodeyUpdateLoader' -as [type])) {
        Add-Type -TypeDefinition @'
using System.Runtime.InteropServices;
public static class CodeyUpdateLoader {
    [DllImport("kernel32.dll")] public static extern uint SetErrorMode(uint mode);
}
'@
    }
    $previousMode = [CodeyUpdateLoader]::SetErrorMode(3)
    $info = [Diagnostics.ProcessStartInfo]::new((Join-Path $Checkout 'target\release\codey.exe'))
    $info.ArgumentList.Add('--codey-record-error')
    $info.UseShellExecute = $false
    $info.CreateNoWindow = $true
    $info.RedirectStandardInput = $true
    $info.Environment['CODEY_APP_STATE_DIR'] = Join-Path $RunDirectory 'smoke-state'
    $process = [Diagnostics.Process]::new()
    $process.StartInfo = $info
    try {
        [void]$process.Start()
        try {
            $record = @{ timestamp = (Get-Date).ToString('o'); platform = 'windows'; event = 'loader_smoke'; operation = 'startup_verification'; error = 'Isolated build smoke test'; context = @{} } | ConvertTo-Json -Compress
            $process.StandardInput.Write($record)
            $process.StandardInput.Close()
        } catch [IO.IOException] { }
        if (-not $process.WaitForExit(15000)) { $process.Kill(); throw 'EXE 加载自检超时' }
        if ($process.ExitCode -ne 0) { throw "EXE 加载失败: $($process.ExitCode)，未交付此次产物" }
    } finally {
        [void][CodeyUpdateLoader]::SetErrorMode($previousMode)
        $process.Dispose()
    }
}

function Publish-UpdateResult {
    param([string]$Cache, [string]$OutputDirectory, [hashtable]$Metadata)
    $output = Assert-UpdateChildPath $OutputDirectory $Cache
    foreach ($name in @('codey.exe', $Metadata.Installer)) {
        $file = Get-Item -LiteralPath (Join-Path $output $name)
        if ($file.Length -le 0) { throw "产物为空: $name" }
    }
    $Metadata.OutputDirectory = $output
    $Metadata.Sha256 = @(Get-ChildItem -LiteralPath $output -File | ForEach-Object {
        @{ File = $_.Name; Hash = (Get-FileHash -LiteralPath $_.FullName -Algorithm SHA256).Hash }
    })
    $json = $Metadata | ConvertTo-Json -Depth 8
    Set-Content -LiteralPath (Join-Path $output 'build-info.json') -Value $json
    $pointer = Assert-UpdateChildPath (Join-Path $Cache 'last-success.json') $Cache
    $pending = Assert-UpdateChildPath (Join-Path $Cache 'last-success.pending.json') $Cache
    Set-Content -LiteralPath $pending -Value $json
    Move-Item -LiteralPath $pending -Destination $pointer -Force
}

function Invoke-CodeyUpdate {
    param([string]$Source, [string]$SelectedChannel, [string]$SelectedTools, [switch]$ShowOutput)
    $sourceRoot = (Resolve-Path -LiteralPath $Source).Path
    foreach ($key in @('GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE')) {
        if ([Environment]::GetEnvironmentVariable($key)) { throw "请在普通终端运行，当前环境设置了 $key" }
    }
    $top = (Invoke-UpdateGit $sourceRoot @('rev-parse', '--show-toplevel')).Output
    if ([IO.Path]::GetFullPath($top) -ne $sourceRoot) { throw '脚本必须放在 Codey 源码的 scripts 目录内' }
    $buildRoot = Assert-UpdateChildPath (Join-Path $sourceRoot '.build-tools') $sourceRoot
    New-Item -ItemType Directory -Path $buildRoot -Force | Out-Null
    # 缓存必须不进入本地补丁；只修改本地 exclude，不改项目 .gitignore。
    $excludePath = (Invoke-UpdateGit $sourceRoot @('rev-parse', '--git-path', 'info/exclude')).Output
    $exclude = [IO.Path]::GetFullPath($excludePath, $sourceRoot)
    if (-not ((Get-Content -LiteralPath $exclude -ErrorAction SilentlyContinue) -contains '/.build-tools/')) {
        Add-Content -LiteralPath $exclude -Value "`n/.build-tools/"
    }
    $cache = Assert-UpdateChildPath (Join-Path $buildRoot 'updater') $sourceRoot
    New-Item -ItemType Directory -Path $cache -Force | Out-Null
    try { $lock = [IO.File]::Open((Join-Path $cache 'build.lock'), 'OpenOrCreate', 'ReadWrite', 'None') }
    catch { throw '已有更新编译任务在运行，请等待完成后再试' }
    $runId = (Get-Date -Format 'yyyyMMdd-HHmmss') + '-' + [Guid]::NewGuid().ToString('N').Substring(0, 6)
    $run = Join-Path $cache "runs\$runId"
    New-Item -ItemType Directory -Path $run -Force | Out-Null
    $log = Join-Path $run 'build.log'
    $oldLocation = Get-Location
    $savedEnv = @{}
    $envNames = @('CARGO_HOME', 'RUSTUP_HOME', 'RUSTUP_AUTO_INSTALL', 'RUSTFLAGS', 'CARGO_ENCODED_RUSTFLAGS', 'CARGO_TARGET_DIR', 'CARGO_BUILD_TARGET', 'CODEY_SKIP_OVERLAY_BUILD', 'PATH')
    foreach ($key in $envNames) { $savedEnv[$key] = [Environment]::GetEnvironmentVariable($key) }
    $step = '检查工具'
    $transcribing = $false
    try {
        Start-Transcript -LiteralPath $log | Out-Null
        $transcribing = $true
        Write-Host "日志: $log"
        if (-not $SelectedTools) { $SelectedTools = Join-Path $buildRoot 'codey-skill-links-tools-20261004' }
        $tools = (Resolve-Path -LiteralPath $SelectedTools).Path
        $env:CARGO_HOME = Join-Path $tools 'cargo'
        $env:RUSTUP_HOME = Join-Path $tools 'rustup'
        $env:RUSTUP_AUTO_INSTALL = '0'
        $rustBin = Join-Path $env:RUSTUP_HOME 'toolchains\stable-x86_64-pc-windows-gnu\bin'
        $linkerBin = Join-Path $rustBin '..\lib\rustlib\x86_64-pc-windows-gnu\bin\self-contained'
        $dlltool = Join-Path $tools 'w64devkit\bin\dlltool.exe'
        foreach ($required in @((Join-Path $rustBin 'cargo.exe'), $dlltool, (Join-Path $tools 'nsis-3.11\makensis.exe'))) {
            if (-not (Test-Path -LiteralPath $required -PathType Leaf)) { throw "构建工具缺失: $required" }
        }
        $env:RUSTFLAGS = "-C link-self-contained=yes -C dlltool=$dlltool"
        $env:CARGO_ENCODED_RUSTFLAGS = $null
        if ($dlltool.Contains(' ')) {
            $env:RUSTFLAGS = $null
            $env:CARGO_ENCODED_RUSTFLAGS = @('-C', 'link-self-contained=yes', '-C', "dlltool=$dlltool") -join [char]31
        }
        $env:PATH = $rustBin + ';' + $linkerBin + ';' + (Join-Path $tools 'w64devkit\bin') + ';' + $env:PATH
        $env:CODEY_SKIP_OVERLAY_BUILD = $null
        $env:CARGO_BUILD_TARGET = $null
        $pnpm = (Get-Command pnpm.cmd -ErrorAction Stop).Source
        foreach ($command in @('node', 'git', 'cargo')) { Get-Command $command -ErrorAction Stop | Out-Null }
        Invoke-UpdateCommand 'cargo' @('--version')
        Invoke-UpdateCommand 'node' @('--version')
        Invoke-UpdateCommand $pnpm @('--version')

        $step = '获取官方最新源码'
        $upstream = 'https://github.com/SuperGness/codey.git'
        $releaseUrl = 'https://github.com/SuperGness/codey'
        if ($SelectedChannel -eq 'Release') {
            $releases = Invoke-RestMethod -Uri 'https://api.github.com/repos/SuperGness/codey/releases?per_page=100' -Headers @{
                'User-Agent' = 'Codey-Local-Builder'; Accept = 'application/vnd.github+json'
            } -TimeoutSec 30 -MaximumRetryCount 2 -RetryIntervalSec 3
            $release = Select-UpdateRelease $releases
            $ref = "refs/tags/$($release.tag_name)"
            $label = $release.tag_name
            $releaseUrl = $release.html_url
        } else {
            $ref = Get-UpdateDefaultRef $sourceRoot $upstream
            $label = $ref.Substring('refs/heads/'.Length)
        }
        Invoke-UpdateGit $sourceRoot @('check-ref-format', $ref) | Out-Null
        $checkout = Initialize-UpdateCheckout $sourceRoot $cache
        Invoke-UpdateGit $checkout @('fetch', '--no-tags', $upstream, $ref) | Out-Null
        $commit = (Invoke-UpdateGit $checkout @('rev-parse', 'FETCH_HEAD^{commit}')).Output
        Write-Host "上游: $label ($commit)"
        $step = '备份并合并本地修复'
        $snapshot = Set-UpdateSource $sourceRoot $cache $commit $run
        $snapshot | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $run 'source-info.json')
        Write-Host "本地补丁: $($snapshot.PatchState)，备份: $($snapshot.Patch)"
        $version = (Get-Content -LiteralPath (Join-Path $checkout 'package.json') -Raw | ConvertFrom-Json).version
        if ($version -notmatch '^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$') { throw "不支持的版本号: $version" }
        if ($SelectedChannel -eq 'Release') {
            $releaseVersion = $label -creplace '^v', ''
            if ($version -ne $releaseVersion) {
                $step = '按官方发布流程注入版本'
                Invoke-UpdateCommand 'node' @((Join-Path $PSScriptRoot 'prepare-local-release.mjs'), $checkout, $releaseVersion, $commit)
                $version = (Get-Content -LiteralPath (Join-Path $checkout 'package.json') -Raw | ConvertFrom-Json).version
                if ($version -ne $releaseVersion) { throw '构建版本与发布标签不一致' }
            }
        }
        $env:CARGO_TARGET_DIR = Join-Path $checkout 'target'
        Set-Location -LiteralPath $checkout
        $step = '安装前端依赖'
        Invoke-UpdateCommand $pnpm @('install', '--frozen-lockfile')
        $step = '编译 Codey'
        Invoke-UpdateCommand $pnpm @('run', 'build')
        $step = '验证 EXE 加载'
        Test-UpdateExecutable $checkout $run
        $step = '生成安装包'
        $installerName = "Codey-$version-windows-x64-setup.exe"
        New-Item -ItemType Directory -Path (Join-Path $checkout 'dist\windows') -Force | Out-Null
        Invoke-UpdateCommand (Join-Path $tools 'nsis-3.11\makensis.exe') @('/INPUTCHARSET', 'UTF8', "/DVERSION=$version", "/DPROJECT_ROOT=$checkout", (Join-Path $checkout 'scripts\installer\windows\Codey.nsi'))
        $step = '交付并记录成功版本'
        $output = Assert-UpdateChildPath (Join-Path $cache "releases\Codey-$version-$runId") $cache
        New-Item -ItemType Directory -Path $output | Out-Null
        Copy-Item -LiteralPath (Join-Path $checkout 'target\release\codey.exe') -Destination $output
        foreach ($file in @('README.md', 'LICENSE', 'THIRD_PARTY_NOTICES.md')) {
            Copy-Item -LiteralPath (Join-Path $checkout $file) -Destination (Join-Path $output $file)
        }
        if (Test-Path -LiteralPath (Join-Path $checkout 'licenses') -PathType Container) {
            Copy-Item -LiteralPath (Join-Path $checkout 'licenses') -Destination (Join-Path $output 'licenses') -Recurse
        }
        Copy-Item -LiteralPath (Join-Path $checkout "dist\windows\$installerName") -Destination (Join-Path $output $installerName)
        Publish-UpdateResult $cache $output @{
            Version = $version; Channel = $SelectedChannel; UpstreamRef = $ref; UpstreamCommit = $commit
            ReleaseUrl = $releaseUrl; SourceHead = $snapshot.SourceHead; PatchState = $snapshot.PatchState
            PatchSha256 = (Get-FileHash -LiteralPath $snapshot.Patch -Algorithm SHA256).Hash
            CompletedAt = (Get-Date).ToString('o'); Installer = $installerName; Log = $log
        }
        Write-Host "`n编译打包成功: $output" -ForegroundColor Green
        Write-Host '退出正在运行的 Codey 后，再运行新目录中的 codey.exe，或安装 setup.exe。此次未切换运行版本。'
        if ($ShowOutput) {
            try { Start-Process explorer.exe -ArgumentList @($output) }
            catch { Write-Warning "无法打开文件夹，请手动打开: $output" }
        }
    } catch {
        Write-Host "`n失败步骤: $step`n$($_.Exception.Message)`n日志: $log`n当前程序和上次成功产物保留；处理报错后可再次双击运行。" -ForegroundColor Red
        throw
    } finally {
        Set-Location -LiteralPath $oldLocation.Path
        foreach ($key in $envNames) { [Environment]::SetEnvironmentVariable($key, $savedEnv[$key]) }
        if ($transcribing) { Stop-Transcript | Out-Null }
        $lock.Dispose()
    }
}

if ($MyInvocation.InvocationName -ne '.') {
    try {
        Invoke-CodeyUpdate -Source (Split-Path -Parent $PSScriptRoot) -SelectedChannel $Channel -SelectedTools $ToolRoot -ShowOutput:$OpenOutput
    } catch {
        Write-Error $_ -ErrorAction Continue
        exit 1
    }
}
