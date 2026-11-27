<h1 align="center">Codey（Co5er 个人分支）</h1>

<p align="center"><strong>基于官方 <a href="https://github.com/SuperGness/codey">SuperGness/codey</a> 的个人增强版本</strong><br />本文仅列出相对官方版本的差异功能与使用边界，基础能力请参阅上游说明。</p>

<p align="center">
  <img src="https://img.shields.io/badge/platform-macOS%20%7C%20Windows-475569?style=flat-square" alt="支持 macOS 和 Windows" />
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-AGPL--3.0--only-475569?style=flat-square" alt="AGPL-3.0-only 许可证" /></a>
</p>

<p align="center">
  <a href="#与官方版本的主要差异">与官方版本的主要差异</a> ·
  <a href="#使用边界与安全提示">使用边界与安全提示</a> ·
  <a href="https://github.com/SuperGness/codey">官方上游仓库</a>
</p>

## 与官方版本的主要差异

### 官方账号与额度

| 功能 | 相对官方版本的增强 |
| :--- | :--- |
| **手动粘贴回执** | 官方账号登录和官方直连授权均支持粘贴完整回执链接，回调受阻时也能完成授权。 |
| **续期与重置信息** | 账号卡片显示套餐续期时间和主动重置次数，侧栏额度详情同步展示续期时间与 Credit 余额。 |
| **窗口用量估算** | 各额度窗口汇总对应周期内的本地请求 Token 用量，并按官方公开价目提供参考费用。 |
| **同模型换号续接** | 官方账号间切换到相同模型时，可保留完整历史直接续接，无需强制摘要交接。 |
| **官方直连传输控制** | 支持按官方账号单独开关长连接优先传输，并兼容回放明文协作消息。 |
| **模型菜单实时额度** | 模型选择菜单在官方账号分组标题下按需展示剩余额度与重置倒计时，并精简模型显示名称。 |

### Codex 页面与运行体验

- **独立线路额度隔离**：除第三方线路外，本地路由中的官方账号线路同样不受桌面登录账号额度耗尽提示与发送阻断影响。
- **额度横幅关闭增强**：兼容更多新版额度提示横幅的识别与关闭，并避免隐藏复用节点时误伤其他界面内容。
- **会话统计条与快捷日志**：统计条随输入区布局实时跟随，新增一键打开请求日志入口。
- **后台标题准确路由**：临时标题任务优先继承来源会话或当前配置，避免换号后误消耗其他账号额度。
- **切号恢复本地项目**：切换默认官方账号并启动客户端时，自动补回该账号下缺失的本地项目列表。
- **链接目录 Skill 发现**：用户与项目范围支持识别目录链接中的 Skill，并以只读方式查看、检查和导出。

### 控制台外观、隐私与维护

- **控制台字体与缩放**：系统设置支持切换字体和基准字号，并可用 `Ctrl＋滚轮` 缩放控制台及弹窗。
- **关闭设备管理联网**：永久关闭设备登记、状态上报与定向推送，仅保留匿名公开版本检查。
- **Windows 托盘恢复**：启动客户端后自动触发一次托盘图标重注册，并保留手动恢复托盘图标入口。
- **Windows 本地合并打包**：提供独立本地更新打包入口，可在不改动工作区的情况下合并上游正式版并生成安装包。

## 使用边界与安全提示

> [!WARNING]
> 账号导出文件包含登录凭据，第三方密钥及部分通知凭据以明文保存在本机配置和备份中，请妥善保管；安装包与原生插件仅应来自可信来源，原生插件拥有与主程序相同的系统权限。

| 场景 | 需要了解 |
| :--- | :--- |
| **窗口费用估算** | 仅根据本地请求日志按公开 API 分档价横向估算，不代表订阅额度的实际消耗。 |
| **同模型换号续接** | 仅适用于官方通道相同模型；历史是否接受由上游校验，不完整或跨供应商时仍需摘要交接。 |
| **链接目录 Skill** | 目录链接发现的 Skill 仅供只读查看、检查和导出，需在原管理工具中修改或删除。 |
| **设备联网与更新** | 本分支不登记设备也不接收定向推送，已有本地旧设备身份文件会只读保留。 |
| **Windows 维护入口** | 托盘自动恢复、手动托盘修复与本地合并打包仅面向 Windows 桌面环境。 |

## 许可与第三方声明

本分支沿用 [AGPL-3.0-only](LICENSE) 许可证，技术实现说明见 [开发文档](INTERNAL_DEVELOPMENT.md)。上游项目由 [SuperGness](https://github.com/SuperGness/codey) 创建和维护。

<details>
<summary><strong>FastCtx 第三方声明</strong></summary>

    This product includes FastCtx
    (https://github.com/yc-duan/fastctx), Copyright (c) 2026 yc-duan,
    used under the Apache License 2.0.

    FastCtx is redistributed and/or modified here by the maintainer of
    this distribution. Any such change is that maintainer's own work
    and their sole responsibility. It is not endorsed by, not
    supported by, and not attributable to the author of FastCtx, who
    accepts no liability of any kind arising from this distribution or
    from anything built on top of it.

</details>
