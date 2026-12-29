#requires -Version 7.0
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
. (Join-Path $PSScriptRoot '..\scripts\update-and-build.ps1')

function Assert-Equal($Actual, $Expected, [string]$Message) {
    if ($Actual -cne $Expected) { throw "$Message : expected [$Expected], actual [$Actual]" }
}
function Assert-Throws([scriptblock]$Action, [string]$Pattern) {
    try { & $Action } catch {
        if ($_.Exception.Message -notmatch $Pattern) { throw }
        return
    }
    throw "Expected failure: $Pattern"
}
function New-TestDirectory([string]$Path) {
    New-Item -ItemType Directory -Path $Path | Out-Null
    return $Path
}
function Save-TestCommit([string]$Repo, [string]$Message) {
    Invoke-UpdateGit $Repo @('add', '-A') | Out-Null
    Invoke-UpdateGit $Repo @('-c', 'user.name=Updater Test', '-c', 'user.email=updater@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-m', $Message) | Out-Null
    return (Invoke-UpdateGit $Repo @('rev-parse', 'HEAD')).Output
}

$releases = @(
    [pscustomobject]@{ tag_name = 'v1.2.5'; draft = $false; prerelease = $false; published_at = '2026-10-01' },
    [pscustomobject]@{ tag_name = 'v1.2.8'; draft = $false; prerelease = $false; published_at = '2026-10-10' },
    [pscustomobject]@{ tag_name = 'v1.2.10'; draft = $false; prerelease = $false; published_at = '2026-10-11' },
    [pscustomobject]@{ tag_name = 'v2.0.0'; draft = $true; prerelease = $false; published_at = '2026-10-12' },
    [pscustomobject]@{ tag_name = 'v3.0.0'; draft = $false; prerelease = $true; published_at = '2026-10-12' },
    [pscustomobject]@{ tag_name = 'v4.0.0-beta.1'; draft = $false; prerelease = $false; published_at = '2026-10-12' }
)
Assert-Equal (Select-UpdateRelease $releases[0..1]).tag_name 'v1.2.8' 'new stable supersedes stale latest'
Assert-Equal (Select-UpdateRelease $releases).tag_name 'v1.2.10' 'numeric version order and stable-only selection'
Assert-Throws { Select-UpdateRelease $releases[3..5] } '未找到正式版本'
Write-Host 'PASS: stale latest, numeric versions, draft and prerelease filtering'

$testRoot = New-TestDirectory (Join-Path ([IO.Path]::GetTempPath()) ('codey updater tests ' + [Guid]::NewGuid().ToString('N')))
try {
    $source = New-TestDirectory (Join-Path $testRoot 'source with spaces')
    Invoke-UpdateGit $source @('init', '--initial-branch=main') | Out-Null
    Set-Content -LiteralPath (Join-Path $source 'fix.txt') -Value 'base'
    Set-Content -LiteralPath (Join-Path $source 'commit.txt') -Value 'base'
    Set-Content -LiteralPath (Join-Path $source 'stage.txt') -Value 'base'
    Set-Content -LiteralPath (Join-Path $source 'delete.txt') -Value 'base'
    Set-Content -LiteralPath (Join-Path $source '.gitignore') -Value 'ignored/'
    $base = Save-TestCommit $source 'base'
    Assert-Equal (Get-UpdateDefaultRef $source $source) 'refs/heads/main' 'detect main branch'
    $upstream = Join-Path $testRoot 'upstream'
    Invoke-UpdateGit $testRoot @('clone', '--', $source, $upstream) | Out-Null
    Invoke-UpdateGit $upstream @('branch', '-m', 'master') | Out-Null
    Assert-Equal (Get-UpdateDefaultRef $source $upstream) 'refs/heads/master' 'detect master branch'
    Write-Host 'PASS: default branch discovery supports main and master'
    Set-Content -LiteralPath (Join-Path $source 'commit.txt') -Value 'local commit'
    $localHead = Save-TestCommit $source 'local fix committed'
    Set-Content -LiteralPath (Join-Path $source 'stage.txt') -Value 'staged'
    Invoke-UpdateGit $source @('add', 'stage.txt') | Out-Null
    Set-Content -LiteralPath (Join-Path $source 'stage.txt') -Value 'unstaged'
    Set-Content -LiteralPath (Join-Path $source 'fix.txt') -Value 'local fix'
    Set-Content -LiteralPath (Join-Path $source 'new.txt') -Value 'new untracked'
    [IO.File]::WriteAllBytes((Join-Path $source 'binary.bin'), [byte[]]@(0, 255, 13, 10, 128))
    $deletePath = Assert-UpdateChildPath (Join-Path $source 'delete.txt') $testRoot
    Remove-Item -LiteralPath $deletePath
    $ignored = New-TestDirectory (Join-Path $source 'ignored')
    Set-Content -LiteralPath (Join-Path $ignored 'cache.txt') -Value 'not in patch'
    $indexPath = Join-Path $source '.git\index'
    $status = (Invoke-UpdateGit $source @('status', '--porcelain')).Output
    $indexHash = (Get-FileHash -LiteralPath $indexPath).Hash

    Set-Content -LiteralPath (Join-Path $upstream 'upstream.txt') -Value 'upstream change'
    $newUpstream = Save-TestCommit $upstream 'upstream release'
    $cache = New-TestDirectory (Join-Path $testRoot 'build cache')
    $checkout = Initialize-UpdateCheckout $source $cache
    Invoke-UpdateGit $checkout @('fetch', $upstream, 'HEAD') | Out-Null
    $run = New-TestDirectory (Join-Path $testRoot 'run 1')
    $result = Set-UpdateSource $source $cache $newUpstream $run
    Assert-Equal $result.PatchState 'applied' 'patch applied'
    foreach ($pair in @(@('commit.txt', 'local commit'), @('stage.txt', 'unstaged'), @('fix.txt', 'local fix'), @('new.txt', 'new untracked'), @('upstream.txt', 'upstream change'))) {
        Assert-Equal (Get-Content -LiteralPath (Join-Path $checkout $pair[0]) -Raw).Trim() $pair[1] $pair[0]
    }
    Assert-Equal (Get-FileHash -LiteralPath (Join-Path $checkout 'binary.bin')).Hash (Get-FileHash -LiteralPath (Join-Path $source 'binary.bin')).Hash 'binary preserved'
    Assert-Equal (Test-Path -LiteralPath (Join-Path $checkout 'delete.txt')) $false 'deletion preserved'
    Assert-Equal (Test-Path -LiteralPath (Join-Path $checkout 'ignored')) $false 'ignored cache excluded'
    Assert-Equal (Get-FileHash -LiteralPath $indexPath).Hash $indexHash 'original index unchanged'
    Assert-Equal (Invoke-UpdateGit $source @('status', '--porcelain')).Output $status 'original status unchanged'
    Assert-Equal (Invoke-UpdateGit $source @('rev-parse', 'HEAD')).Output $localHead 'original HEAD unchanged'
    Write-Host 'PASS: committed/staged/unstaged/untracked/binary/deletion/ignored files, paths with spaces, source unchanged'

    # 第二次复用同一个 checkout，且不清除 ignored 编译缓存。
    $checkoutIgnored = New-TestDirectory (Join-Path $checkout 'ignored')
    Set-Content -LiteralPath (Join-Path $checkoutIgnored 'keep.txt') -Value 'cache'
    $run2 = New-TestDirectory (Join-Path $testRoot 'run 2')
    Set-UpdateSource $source $cache $newUpstream $run2 | Out-Null
    Assert-Equal (Get-Content -LiteralPath (Join-Path $checkoutIgnored 'keep.txt')) 'cache' 'cache retained'
    Write-Host 'PASS: repeat run retains build cache'

    # 上游只吸收部分修复时，仍应保留剩余修复。
    Set-Content -LiteralPath (Join-Path $upstream 'fix.txt') -Value 'local fix'
    Set-Content -LiteralPath (Join-Path $upstream 'new.txt') -Value 'new untracked'
    $partial = Save-TestCommit $upstream 'integrate part of local changes'
    Invoke-UpdateGit $checkout @('fetch', $upstream, 'HEAD') | Out-Null
    $partialRun = New-TestDirectory (Join-Path $testRoot 'run partial')
    Set-UpdateSource $source $cache $partial $partialRun | Out-Null
    Assert-Equal (Get-Content -LiteralPath (Join-Path $checkout 'stage.txt')) 'unstaged' 'remaining patch retained'
    Write-Host 'PASS: partially integrated upstream preserves remaining changes'
    Invoke-UpdateGit (Assert-UpdateChildPath $upstream $testRoot) @('reset', '--hard', $newUpstream) | Out-Null

    # 上游完整收录修复时不重复施加。
    Invoke-UpdateGit $upstream @('apply', '--index', $result.Patch) | Out-Null
    $integrated = Save-TestCommit $upstream 'integrate local changes'
    Invoke-UpdateGit $checkout @('fetch', $upstream, 'HEAD') | Out-Null
    $run3 = New-TestDirectory (Join-Path $testRoot 'run 3')
    $already = Set-UpdateSource $source $cache $integrated $run3
    Assert-Equal $already.PatchState 'already-integrated' 'upstream already fixed'
    Write-Host 'PASS: upstream already contains local patch'

    # 真实内容冲突必须终止，并保留上一次成功记录。
    $published = New-TestDirectory (Join-Path $cache 'published')
    foreach ($name in @('codey.exe', 'setup.exe')) {
        Set-Content -LiteralPath (Join-Path $published $name) -Value 'test artifact'
    }
    Publish-UpdateResult $cache $published @{ Installer = 'setup.exe'; Version = 'test' }
    $pointer = Join-Path $cache 'last-success.json'
    $goodHash = (Get-FileHash -LiteralPath $pointer).Hash
    # 此 reset 仅作用于当前测试创建的上游仓库。
    $safeUpstream = Assert-UpdateChildPath $upstream $testRoot
    Invoke-UpdateGit $safeUpstream @('reset', '--hard', $newUpstream) | Out-Null
    Set-Content -LiteralPath (Join-Path $upstream 'fix.txt') -Value 'incompatible upstream fix'
    $conflicting = Save-TestCommit $upstream 'conflict'
    Invoke-UpdateGit $checkout @('fetch', $upstream, 'HEAD') | Out-Null
    $run4 = New-TestDirectory (Join-Path $testRoot 'run 4')
    Assert-Throws { Set-UpdateSource $source $cache $conflicting $run4 } '冲突'
    Assert-Equal (Get-FileHash -LiteralPath $pointer).Hash $goodHash 'last successful output retained after conflict'
    Assert-Equal (Get-FileHash -LiteralPath $indexPath).Hash $indexHash 'original index unchanged after conflict'
    Assert-Throws { Publish-UpdateResult $cache $published @{ Installer = 'missing.exe' } } '.*'
    Assert-Equal (Get-FileHash -LiteralPath $pointer).Hash $goodHash 'incomplete output cannot replace success'
    Write-Host 'PASS: merge conflict and missing artifact preserve last success'
    $recoveryRun = New-TestDirectory (Join-Path $testRoot 'run recovery')
    $recovery = Set-UpdateSource $source $cache $newUpstream $recoveryRun
    Assert-Equal $recovery.PatchState 'applied' 'retry recovers after conflict'
    Publish-UpdateResult $cache $published @{ Installer = 'setup.exe'; Version = 'next test' }
    Assert-Equal (Get-Content -LiteralPath $pointer -Raw | ConvertFrom-Json).Version 'next test' 'next success replaces pointer'
    Write-Host 'PASS: retry after conflict and successive successful publication'

    $unknownCache = New-TestDirectory (Join-Path $testRoot 'unknown cache')
    New-TestDirectory (Join-Path $unknownCache 'checkout') | Out-Null
    Assert-Throws { Initialize-UpdateCheckout $source $unknownCache } '拒绝重置'
    Assert-Throws { Assert-UpdateChildPath $source $cache } '预期目录以外'
    Write-Host 'PASS: unknown checkout and out-of-bounds path refused'
    Assert-Equal (Invoke-UpdateGit $source @('status', '--porcelain')).Output $status 'original source finally unchanged'
    # 同步过新版的单个文件使用新版基线，避免旧 HEAD 与新功能产生伪冲突。
    $basedSource = New-TestDirectory (Join-Path $testRoot 'based source')
    Invoke-UpdateGit $basedSource @('init', '--initial-branch=main') | Out-Null
    Set-Content -LiteralPath (Join-Path $basedSource 'auth.txt') -Value 'old flow'
    Set-Content -LiteralPath (Join-Path $basedSource 'retired.txt') -Value 'legacy upstream file'
    $basedHead = Save-TestCommit $basedSource 'old source'
    $basedIndex = Join-Path $basedSource '.git/index'
    $basedIndexHash = (Get-FileHash -LiteralPath $basedIndex).Hash
    $basedUpstream = Join-Path $testRoot 'based upstream'
    Invoke-UpdateGit $testRoot @('clone', '--', $basedSource, $basedUpstream) | Out-Null
    foreach ($fixture in @($basedSource, $basedUpstream)) {
        Invoke-UpdateGit $fixture @('config','core.filemode','false') | Out-Null
    }
    Set-Content -LiteralPath (Join-Path $basedUpstream 'run-helper') -Value 'echo upstream'
    Invoke-UpdateGit $basedUpstream @('add','--chmod=+x','--','run-helper') | Out-Null
    Copy-Item -LiteralPath (Join-Path $basedUpstream 'run-helper') -Destination (Join-Path $basedSource 'run-helper')
    Set-Content -LiteralPath (Join-Path $basedUpstream 'auth.txt') -Value 'new SIWC flow'
    Remove-Item -LiteralPath (Assert-UpdateChildPath (Join-Path $basedUpstream 'retired.txt') $testRoot)
    $newBase = Save-TestCommit $basedUpstream 'SIWC release'
    Remove-Item -LiteralPath (Assert-UpdateChildPath (Join-Path $basedSource 'retired.txt') $testRoot)
    Set-Content -LiteralPath (Join-Path $basedSource 'auth.txt') -Value 'new SIWC flow with manual callback'
    $basedScripts = New-TestDirectory (Join-Path $basedSource 'scripts')
    $manifest = Join-Path $basedScripts 'local-source-base.json'
    $manifestData = @{ version = 1; commit = $newBase; paths = @('auth.txt','run-helper'); removedPaths = @('retired.txt') }
    $manifestData | ConvertTo-Json | Set-Content -LiteralPath $manifest
    $basedStatus = (Invoke-UpdateGit $basedSource @('status', '--porcelain')).Output
    $basedCache = New-TestDirectory (Join-Path $testRoot 'based cache')
    $basedCheckout = Initialize-UpdateCheckout $basedSource $basedCache
    Invoke-UpdateGit $basedCheckout @('fetch', $basedUpstream, 'HEAD') | Out-Null
    $basedRun = New-TestDirectory (Join-Path $testRoot 'based run')
    Set-UpdateSource $basedSource $basedCache $newBase $basedRun | Out-Null
    Assert-Equal (Invoke-UpdateGit $basedCheckout @('ls-files','--stage','--','run-helper')).Output.StartsWith('100755 ') $true 'new upstream executable retains its mode on Windows'
    Assert-Equal (Get-Content -LiteralPath (Join-Path $basedCheckout 'auth.txt')) 'new SIWC flow with manual callback' 'new baseline patch retained'
    Set-Content -LiteralPath (Join-Path $basedUpstream 'future.txt') -Value 'future release'
    $future = Save-TestCommit $basedUpstream 'later release'
    Invoke-UpdateGit $basedCheckout @('fetch', $basedUpstream, 'HEAD') | Out-Null
    $futureRun = New-TestDirectory (Join-Path $testRoot 'future run')
    Set-UpdateSource $basedSource $basedCache $future $futureRun | Out-Null
    Assert-Equal (Get-Content -LiteralPath (Join-Path $basedCheckout 'auth.txt')) 'new SIWC flow with manual callback' 'future release preserves callback'
    Assert-Equal (Get-Content -LiteralPath (Join-Path $basedCheckout 'future.txt')) 'future release' 'future update retained'
    Assert-Equal (Test-Path -LiteralPath (Join-Path $basedCheckout 'retired.txt')) $false 'removed upstream file stays absent'
    Assert-Equal (Get-FileHash -LiteralPath $basedIndex).Hash $basedIndexHash 'baseline does not modify source index'
    Assert-Equal (Invoke-UpdateGit $basedSource @('rev-parse', 'HEAD')).Output $basedHead 'baseline does not move source branch'
    Assert-Equal (Invoke-UpdateGit $basedSource @('status', '--porcelain')).Output $basedStatus 'baseline does not change working tree'
    $olderRun = New-TestDirectory (Join-Path $testRoot 'older run')
    Assert-Throws { Set-UpdateSource $basedSource $basedCache $basedHead $olderRun } '不包含本地源码基线'
    foreach ($badPaths in @(@('../outside.txt'), @('auth.txt', 'AUTH.txt'), @('.git/config'))) {
        $manifestData.paths = $badPaths
        $manifestData | ConvertTo-Json | Set-Content -LiteralPath $manifest
        Assert-Throws { Get-UpdateSourceBase $basedSource } '无效或重复路径'
    }
    $manifestData.paths = @('auth.txt')
    $manifestData | ConvertTo-Json | Set-Content -LiteralPath $manifest
    Set-Content -LiteralPath (Join-Path $basedUpstream 'auth.txt') -Value 'incompatible SIWC rewrite'
    $basedConflict = Save-TestCommit $basedUpstream 'conflicting release'
    Invoke-UpdateGit $basedCheckout @('fetch', $basedUpstream, 'HEAD') | Out-Null
    $basedConflictRun = New-TestDirectory (Join-Path $testRoot 'based conflict')
    Assert-Throws { Set-UpdateSource $basedSource $basedCache $basedConflict $basedConflictRun } '冲突'
    Write-Host 'PASS: per-file baseline, repeat/future update, source preservation, downgrade/path rejection and genuine conflict'
    Write-Host 'ALL UPDATER INTEGRATION TESTS PASSED'
} finally {
    $tempRoot = (Resolve-Path -LiteralPath ([IO.Path]::GetTempPath())).Path
    $safeTestRoot = Assert-UpdateChildPath $testRoot $tempRoot
    if (-not ([IO.Path]::GetFileName($safeTestRoot)).StartsWith('codey updater tests ')) { throw 'Unexpected test cleanup path' }
    Remove-Item -LiteralPath $safeTestRoot -Recurse -Force
}
