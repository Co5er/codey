# Stage 2（P1）：彻底脱离上游、物理裁剪与核心加固契约

> 本阶段并行执行：后端由 GPT-6.3 Astra Max Fast 负责，前端由 Fable 5.2 Max 负责。

## 一、物理裁剪清单（脱离上游后直接删除）

1. **上游云发布平台与设备遥测死代码**
   - 后端：`backend/src/commands/updates.rs` 中不可达的设备注册/遥测上报/定向发布/管理端回滚死代码、`get_device_machine_no` 命令及配置字段 `release_admin_url` / `release_build_id`（反序列化保持宽容兼容旧 JSON，不删除用户已有旧设备文件）。
   - CI/脚本：删除 `.github/workflows/release-maintenance.yml`、`scripts/release-automation.mjs`、`scripts/release-note-batches.mjs`、`scripts/release-policy.mjs` 及对应测试；解除 `.github/workflows/build-desktop.yml` 对已停用管理平台 HTTPS URL 的强制依赖。
   - 前端：从 `src/api.ts` 和 `src/dev/mockApi.ts` 移除 `get_device_machine_no`；侧栏 GitHub 链接改为 `https://github.com/Co5er/codey`。
2. **便携版单版本哈希 Skydive 接管**
   - 删除 `backend/src/cdp/skydive.rs`、`backend/src/cdp/skydive.js`、`tests/skydive-portable.test.mjs` 及其在 `cdp.rs` / `lib.rs` 中的挂载。
3. **无界面暗特性 `portable_handoff_v2` 与 `/mcp/history`**
   - 删除 `backend/src/local_router/handoff_selection.rs`、`backend/src/local_router/history_mcp.rs`、`backend/src/codex_config/history_mcp.rs`、`scripts/bench-handoff.mjs`、`tests/bench-handoff.test.mjs`、`docs/rfc-performance-handoff.md` 及其路由/启动分支（**保留 `rollout_recovery.rs`** 供手动跨线交接使用；旧配置中的 `portableHandoffV2` 字段反序列化忽略即可）。
4. **冷启动双 MP4 开屏动画**
   - 删除 `backend/src/renderer_asset_patch/startup.rs`、`backend/src/renderer_asset_patch/startup_player.js`、`backend/resources/startup-animation/`（`intro.mp4`、`loop.mp4`）及其在 `renderer_asset_patch.rs` 中的挂载。
5. **脆弱的边缘宿主屏蔽补丁**
   - 删除 `public/security-warning-shield.js`、`tests/security-warning-shield.test.mjs` 及 `cdp.rs` 注入；前端同步移除 `FeaturePolicyCard.tsx` 中的 `hideFullAccessWarning` 开关与 `publicConfigSummary.ts` 字段（后端 `CodeyConfig` 反序列化宽容忽略旧字段）。
   - 删除 `backend/src/pet_slim_patch.rs`、`public/pet-control-shield.js`、`tests/pet-control-shield.test.mjs` 及其在 `launcher.rs` / `cdp.rs` / `renderer_asset_patch.rs` 中的挂钩。
6. **日志页构建期 `String.raw` 伪组件库**
   - 前端将 `scripts/build-overlay.mjs` 中约 250 行 `String.raw` 无类型 JSX 迁移为正规 TypeScript 模块 `src/components/request-log-ui/index.tsx` 并纳入 `tsc --noEmit` 类型检查。

## 二、核心可靠性与性能加固契约

### 后端（GPT-6.3 Astra Max Fast）
1. **模型写操作统一乐观并发控制（`expectedRevision`）**
   - `save_selected_models`、`save_default_model`、`save_official_route_models` 全部支持并校验 `expectedRevision`（传入时严格与当前 `settings_revision` 比对，冲突返回与其他配置写命令一致的冲突提示文案，使前端 P0 修订号自愈机制自动生效）。
2. **修复 `fetch_route_models` 持锁与预写竞态**
   - 远程模型拉取与用户确认置于写锁之外；获取配置写锁并复核 `expectedRevision` 和线路身份之后，再写入共享运行时目录与配置。
3. **修复配置持久化断电缺失窗口 & 保存成功误报错**
   - `ConfigStore::persist`：先写并 sync 新配置临时文件 -> 复制旧主文件到滚动备份 -> 原子替换主文件（消灭先 rename 移走主文件导致的缺失窗口）。
   - `finish_codey_config_save`：配置落盘并递增修订号后，若后续视图状态查询失败不再把整次保存返回为 `Err`，而是保留已提交配置并返回可重试警告。
4. **流式 vs 聚合工具终态统一**
   - 修复 `backend/src/local_router/sse_chat.rs` 中 `finish_reason=length` 截断工具参数 JSON 时，流式路径拒绝而聚合路径仍标 `completed` 的语义不一致。
5. **渲染器补丁按功能组原子回退**
   - `backend/src/renderer_asset_patch.rs` / `.js`：同一功能组内任一必需门禁失配时，不向当前页面下发半成品改写结果，回退该组原源码。
6. **异步运行时与冷却落盘性能修复**
   - `backend/src/lib.rs`：`build_async_runtime()` 主桌面进程 worker 线程数由硬编码 `2` 调整为 `std::thread::available_parallelism().map(|n| n.get().clamp(2, 4)).unwrap_or(4)`。
   - `backend/src/local_router/account_cooldown.rs`：移除请求热路径上的同步磁盘写入与 `fsync`，改为阻塞线程池异步/合并落盘。
   - `backend/src/launch_proxy_relay.rs`：支持在 Codex 停止或上游代理变更时关闭并回收不再使用的回环中继任务。
   - `vendor/CodeyRuntime/crates/codey-runtime-core/src/std_ext.rs`：修复 `Version::eq` 与 `Ord::cmp` 对构建元数据的语义不一致。

### 前端（Fable 5.2 Max）
1. **模型写操作全面携带 `expectedRevision`**
   - `useModelSelection.ts` 与 `App.tsx` 调用 `save_selected_models`、`save_default_model`、`save_official_route_models` 时传入 `expectedRevision: config.settingsRevision`；同时修复 `App.tsx` 忽略 `applyRouteResult` 返回布尔值导致过期响应污染模型选择器的问题。
2. **修复 Semver 预发布判定与独立版更新文案**
   - `useAppUpdates.ts` 正确按 Semver 规则识别预发布标识（不将 `+build-meta` 中的 `-` 误判为预发布）。
3. **补齐全部 `public/*.js` 语法检查门禁**
   - `package.json` 的 `check` 脚本动态遍历 `public/*.js` 与 `backend/src/renderer_asset_patch.js` 执行 `node --check`，再运行 `tsc --noEmit`。
4. **导航按需隐藏偏好（可选瘦身）**
   - 在 `SettingsLayout.tsx` + `SystemSettingsDialog.tsx` 增加轻量的本机外观偏好，允许用户隐藏不常用的边缘导航页（提示词优化 / 子代理优化 / Codey 插件 / 存储清理），默认全部显示，核心页（基础功能 / 线路与模型 / MCP / Skill / 系统设置）不可隐藏。
5. **收尾两处 CSS 细节**
   - 修复 `.route-tab-pane-routes` 底部内边距被重置及只读模式空账号容器多出空白的问题。
