# Standalone Architecture & Roadmap

| Document | Role | When to Read |
| --- | --- | --- |
| [P0 Contracts](./p0-contracts.md) | P0 安全、数据一致性与生产回归修复的前后端接口契约 | 实施或验收 P0 后端/前端改动时 |
| [Routes & Models UI Design](./routes-ui-design.md) | 「线路与模型」合并重构与前端样式收敛规范 | 实施 P2/前端线路与模型页面重构时 |

## 核心决策（2026-12-30 确认）

1. **彻底脱离上游（`SuperGness/codey`）**：本仓库 `origin`（`https://github.com/Co5er/codey.git`）正式转入完全自主研发维护模式，不再背负上游三方合并包袱；可按自研优先级直接物理清理死代码、上游云发布平台与低 ROI 脆弱模块。
2. **保留核心基座**：官方多账号 OAuth/SIWC 与额度冷却自动换号、多协议 `local_router` 转发与模型目录热更新、独立线路额度阻断解除、MCP/Skill 链接目录发现、基础会话导入导出、请求日志与会话用量统计条、Windows 托盘恢复。
3. **分阶段落地**：
   - **Stage 0（已完成，`77acd5e42` / `d4dc1f959`）**：清理脏文件与空壳目录，落干净独立基线并推送至 `origin/master`，初始化 `mini-trellis`。
   - **Stage 1（P0 止血，已完成，`1e417ea5f`）**：后端（GPT-6.3 Astra Max Fast）+ 前端（Fable 5.2 Max）并行完成安全脱敏、日志只读令牌分离、存储清理数据安全与并发扫描、CDP 桥接代际隔离、默认关闭上游更新、以及前端修订号自愈与生产样式回归修复。
   - **Stage 2（P1 脱离上游与核心裁剪，已完成，`6095e6eab`）**：物理移除上游云发布平台/设备遥测死代码、便携版单版本 Skydive、`portable_handoff_v2` 暗特性、开屏动画、`security-warning-shield.js`、`pet_slim_patch.rs`/`pet-control-shield.js`，净削减 14,717 行；补齐模型写操作乐观并发锁、流式/聚合工具终态统一、配置持久化原子安全、Tokio 线程数自适应、冷却异步落盘、代理中继回收、有类型日志组件库与侧栏导航隐藏偏好。
   - **Stage 3（P2 前端「线路与模型」重构，已完成）**：在 `src/features/routes/` 落地统一线路一等对象（官方/第三方/插件/失效账号合并统一列表 + 展开双卡离线模型表 + 右侧编辑/目录/路由设置抽屉 + 跨线路模型覆盖矩阵 + 259 行精简 `routes.css`），删除旧巨石 `ModelSection.tsx` / `OfficialAccountsPanel.tsx` / `styles.models.css`。
4. **工程规范**：遵循根目录 [AGENTS.md](../../../AGENTS.md)——不提交 `plugins/`；前端改动须通过 `pnpm check`、`pnpm test:js`、`pnpm vite:build`；每次 Rust 编译/测试完成后在任务交付前统一清理指定的三个构建缓存目录。
