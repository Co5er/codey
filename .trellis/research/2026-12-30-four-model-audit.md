# 2026-12-30 四模型全仓审计与裁剪结论

## 参与模型与分工
- **Carbon High (`gemini-4-carbon`)**：全仓模块体量扫描、低 ROI 模块识别、上游合并税与 Tokio/内存预算分析。
- **GPT-6.3 Astra Max Fast (`gpt-6.3-astra`, priority)**：底层安全、锁与竞态、持久化原子性、流式/聚合协议一致性与构建链路审计。
- **Fable 5.2 Max (`claude-fable-5-2`)**：全仓审计 + 前端样式令牌/Shadow DOM 病理 + 线路统一 IA 与跨线路模型覆盖矩阵设计。
- **Opus 5.6 Max (`claude-opus-5-6`)**：全仓审计 + 无头 Chromium 生产包实测截图 + 修订号死路复现 + 交互式前端原型。

## 关键发现汇总
- **工作区基线**：审计时 `HEAD` 停在 `ccde32c78`，工作区含 559 项未提交变更及 2.3 MB 无关 `.github/skills/impeccable/` 资产和 29 个空壳目录；已在 `77acd5e42` 完成清理并推至 `origin/master`。
- **P0 关键问题**：`redacted_config` 未清除真实密钥 + `codey:config-changed` 广播整份配置；Windows `atomic_write_private` 无 ACL/DPAPI；`router-token` 静态复用于浏览器日志 URL 且与推理共用权限；存储清理默认勾删 Codex 数据库且吞掉部分失败，并发扫描被桥接串行锁死；CDP 桥接重载重置序号缺代际隔离；默认更新指向上游 R2 存在误覆盖风险；前端修订号死路、同步弹窗卡死、浅色强调色分裂、账号页 `padding: 0`、额度默认空白、`document.querySelector` 无法穿透 Shadow DOM、插件线路编辑死路。
- **独立后可物理裁剪的模块（Stage 2 / P1）**：上游云发布平台与设备遥测死代码（`updates.rs` / `release-automation.mjs` / `build-desktop.yml` 平台依赖）、便携版单版本哈希 `skydive.rs`、无 UI 暗特性 `portable_handoff_v2` & `/mcp/history`、冷启动双 MP4 开屏动画、`security-warning-shield.js`、`quota-notice-dismiss.js` 冗余 DOM 正则、`pet_slim_patch.rs`、上游反馈二维码、构建期 `String.raw` 伪日志组件库、以及按个人自研定位评估瘦身的 `olem_manager` / `subagent_gate` 过度编排 / `prompt_optimization` 重复协议栈。
