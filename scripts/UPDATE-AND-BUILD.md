# 一键更新与编译

在仓库根目录双击 **更新并编译Codey.cmd**。从 SuperGness/codey 最近 100 条发布记录中选择版本号最高的正式版（排除草稿和实验版），合并本地修复，编译并生成 Windows 安装包。成功后自动打开产物文件夹。发布标签与源码版本不同时，使用上游官方脚本注入正确版本。

退出当前 Codey，再运行产物目录里的 `codey.exe`，或运行 `Codey-版本-windows-x64-setup.exe` 安装。脚本不会自行关闭 Codey / Codex，也不会替换正在使用的程序。

## 保存位置

- 工具链：`.build-tools/codey-skill-links-tools-20261004`，复用已迁移的 Rust、Cargo 缓存、w64devkit 和 NSIS。
- 独立源码及编译缓存：`.build-tools/updater/checkout`，后续重复使用，不每次新建一套工具链。
- 完整日志与本地补丁：`.build-tools/updater/runs/运行编号`。
- 成功产物：`.build-tools/updater/releases/Codey-版本-运行编号`。
- 最新成功记录：`.build-tools/updater/last-success.json`；每个产物目录另有 `build-info.json`，记录提交、补丁校验值和 EXE SHA256。

原仓库的分支、暂存区和代码保持原样；只有隔离的构建源码更新。脚本会保留本地提交、未提交改动和未忽略的新文件。已经同步到新版的部分源码由 `scripts/local-source-base.json` 记录对应提交和文件，生成补丁时采用各自基线；每次运行会备份此记录，旧版本不包含该基线时停止更新。更新时请避免同时编辑源码或执行其他 Git 操作。

网络失败、补丁冲突、工具链不兼容或编译失败都会停止；不会把失败结果标为最新成功版本。窗口会显示失败步骤和日志位置。冲突时保留补丁和构建仓库供排查，不会自动丢弃修复。

## 环境和可选命令

此入口面向当前 Windows x64 环境，需要 PATH 中的 PowerShell 7、Git、Node.js、pnpm、Go，以及上述本地工具链。正常升级会下载新增依赖，不会重复安装整套工具链；首次隔离编译会新增编译缓存并花较长时间。上游若提高依赖版本要求，需按日志升级对应工具。

默认正式版：

```powershell
pwsh -NoProfile -NonInteractive -File .\scripts\update-and-build.ps1
```

明确需要开发分支时（Main 表示远程默认分支，自动识别 master/main）：

```powershell
pwsh -NoProfile -NonInteractive -File .\scripts\update-and-build.ps1 -Channel Main
```

可用 `-ToolRoot "其他工具链目录"` 指定同样布局的工具链。该脚本不会修改系统 PATH、向远程推送代码或提交本地修改。

## 系统托盘恢复

本地构建会在 Codex 成功启动后，对本次宿主的托盘窗口执行一次有超时限制的重新注册，处理强制重启残留的图标登记。记录写入诊断日志的 `launcher.windows_tray_refresh` 事件；`refresh_requested` 表示消息已送达，不等于系统一定接受了图标注册。该处理随本地补丁进入后续一键更新，不会定期刷新或广播给其他应用。

运行过程中再次消失时，仍可双击根目录的 `恢复托盘图标.cmd` 请求恢复。此入口不关闭应用、不重启资源管理器、不修改显示设置；未找到托盘窗口会报错，宿主已销毁托盘对象时可能无效，仍需目视确认。

若图标仍在时钟旁 `^` 的隐藏区域，在 Windows 任务栏设置中开启对应图标即可。多个宿主同时运行时，使用 `scripts/repair-windows-tray.ps1 -ExecutablePath 宿主EXE路径` 指定目标；`-DiagnoseOnly` 只检查窗口。

## 脚本回归检查

```powershell
pwsh -NoProfile -NonInteractive -File .\tests\update-and-build.test.ps1
```

检查使用临时 Git 仓库，不访问网络或启动 Codey 桌面。
