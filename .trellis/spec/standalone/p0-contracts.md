# P0 后端与前端整改契约

> 范围：P0 立即止血项。后端由 GPT-6.3 Astra Max Fast 负责（`backend/`、`vendor/CodeyRuntime/`、`crates/`、`public/codey-bridge.js`），前端由 Fable 5.2 Max 负责（`src/`、对应前端 `tests/`）。

## 1. 敏感配置脱敏与事件收窄

### 后端契约（`backend/src/commands.rs` 等）
- `redacted_config` **必须清空所有密钥明文**，仅保留布尔标志：
  - `profile.api_key` -> 清空，保留 `profile.api_key_configured`
  - `prompt_optimization.api_key` -> 清空，保留 `prompt_optimization.api_key_configured`
  - `webhook.channels[*]` -> 统一清空 `bot_token`、`context_token`、`get_updates_buf` 和敏感 `url`（Feishu/Wecom/Webhook/Ntfy 等所有带密钥或私密地址的通道），保留 `url_configured`、`bot_token_configured`、`context_token_configured`
- 保存路径继续使用已有 `merge_redacted_secret` / `merge_redacted_secrets`（`backend/src/config/types.rs`）：空字符串且 `clear* != true` 时保留后端已存密文，`clear* == true` 或非空字符串时更新/清空。
- 同步更新 `backend/src/commands/tests.rs` 中原断言“明文密钥回传渲染器”的旧测试，改为断言明文已被清空且保存未改动字段时密文不丢失。
- 禁用/忽略无 UI 入口的 `user_scripts` 自动注入，并在 `backend/src/fs_util.rs` Windows 路径补充安全收紧（避免权限过宽；现有单测和本机读取保持兼容）。

### 前端契约（`src/App.tsx`、通知编辑器、`src/ModelSection.tsx` 等）
- `window.dispatchEvent(new CustomEvent("codey:config-changed", ...))` **禁止广播整份配置对象**；仅发送消费者需要的最小安全摘要：
  ```ts
  detail: {
    config: {
      settingsRevision: result.config.settingsRevision,
      codeyUpdatePolicy: result.config.codeyUpdatePolicy,
      hideFullAccessSecurityWarning: result.config.hideFullAccessSecurityWarning,
      promptOptimization: {
        enabled: result.config.promptOptimization.enabled,
        mode: result.config.promptOptimization.mode,
        apiKeyConfigured: result.config.promptOptimization.apiKeyConfigured,
      },
    },
  }
  ```
- 检查所有配置编辑表单（线路 API Key、提示词优化 API Key、飞书/企微/Webhook/Ntfy/Telegram/微信通道），确保接收空字符串 + `*Configured: true` 时可正常展示占位符、校验通过且不误清空已保存密钥。

## 2. 独立请求日志只读令牌与推理令牌隔离

### 后端契约（`backend/src/local_router/`、`backend/src/commands.rs`）
- 路由推理令牌（`router-token`）改为每次主程序启动实例独立生成（不再跨重启永久静态复用），仅供 Codex 推理接口及本机受控调用使用。
- 浏览器打开请求日志页（`open_request_log` -> `request_log_url`）改用**独立签发的日志会话令牌**（例如带 `codey-log-` 前缀的一次性/短时只读会话令牌，或专用独立密钥）：
  - 该日志令牌**仅允许访问请求日志只读查询端点**（如 `/codey/api/load_codey_config` 裁剪目录视图、`query_route_request_log*`、`get_route_request_log*` 等日志页面所需只读命令）；
  - **严格拒绝**该令牌调用 `/v1/responses`、`/v1/chat/completions`、`/v1/messages`、`/v1/images/*`、`/codey/api/appserver`、任意写配置/清空日志/导出账号凭据等高权接口（返回 401/403）。
  - 请求日志页如需支持清空日志，须保留明确鉴权边界或仅允许在设置控制台桥接中触发，或通过独立短时确认机制控制；保持 `request-logs-entry.tsx` 正常加载与分页筛选（`x-codey-router-token` 请求头或兼容新头名保持前后端一致——**约定继续使用 `x-codey-router-token` 传递日志会话令牌，同时保留 URL `#fragment` 传入后立刻 `sessionStorage` 存储并清除 hash，不改变前端现有协议字段名**，除非额外增加一次性票据换取接口 `/codey/api/request-log-session`）。
  - **明确接口约定**：后端在打开日志页时生成短时一次性票据（或直接签发独立日志只读令牌 `codey-log-<uuid>`），并通过 `x-codey-router-token` 校验只读白名单；这样 `src/request-logs-entry.tsx` 零破坏即可工作，同时支持在后端校验范围并补充清空按钮降级提示（如果只读会话拒绝清空，前端给清晰提示或隐藏清空按钮）。

## 3. 存储清理数据安全与串行桥接并发解锁

### 后端契约（`backend/src/storage_cleanup/`、`backend/src/commands/storage_cleanup.rs`、`vendor/CodeyRuntime/crates/codey-runtime-core/src/bridge.rs`）
- `extra_scopes.rs`：**立即取消 Codex 会话数据库残留项的默认推荐勾选**（改为非默认勾选的显式手动高级项）。
- `codex_threads.rs` & `executor.rs`：分批事务删除前每批重新核对最新存活会话集合；如部分批次已提交而后续批次或 `VACUUM` 失败，**绝不吞为 `skipped` 并报 `ok`**，必须如实返回已删除字节/条数与 `partial` / 错误明细。
- `commands/storage_cleanup.rs` & `bridge.rs`：
  - `start_scan` 不再阻塞串行桥接通道直到扫描结束，改为注册后台任务并立即返回 `{ status: "started", scanId }`（或保留兼容返回结构，并将扫描/进度/取消命令加入 `bridge_path_can_run_concurrently` 白名单，确保 `scan_progress` 和 `cancel_scan` 永远不被 `start_scan` 阻塞）；
  - **前后端精确约定**：为保持最小破坏与清晰状态机，把 `storage_cleanup_scan_progress`、`storage_cleanup_cancel_scan`（及对应的 bridge path）加入 `bridge_path_can_run_concurrently` 并发白名单，同时修复 `start_scan` 异常返回时 `active` 清理遗漏（用 Drop Guard 保证退出必清），并让 `cancel_scan` 返回 `{ status: "ok", cancelled: bool }` 区分实际取消与无任务。

## 4. CDP 桥接文档代际与执行上下文隔离

### 后端 + 桥接脚本契约（`vendor/CodeyRuntime/crates/codey-runtime-core/src/bridge.rs`、`public/codey-bridge.js`）
- `public/codey-bridge.js` 每次安装/加载生成唯一随机 `documentId`（或递增代际 + 随机 nonce），调用宿主绑定时在 payload 中携带 `docId`；
- `bridge.rs` 解析绑定调用时记录 `(executionContextId, sessionId, docId, requestId)`，严格拒绝缺失预期 `sessionId` 的调用；回传完成结果时核对当前活跃上下文与 `docId`，页面导航或重装桥接时立刻作废旧文档的挂起请求，防止重载后旧响应兑现新文档同序号请求。

## 5. 彻底脱离上游更新与工作区自防覆盖

### 后端契约（`backend/src/config/types.rs`、`backend/src/commands/updates.rs`）
- `CodeyConfig::default()` 将 `codey_update_policy` 默认改为 `CodeyUpdatePolicy::Off`，清空默认上游 R2 `DEFAULT_UPDATE_BASE_URL`（设为 `""`），防止个人独立版本误下载上游官方安装包覆盖自身。
- 修复 `updates.rs` 中 `ActiveUpdateDownloadGuard` 忽略插入结果与并发共享临时文件的竞态。
- 移除 `src/App.tsx` 中向上游 R2 请求二维码图片的 `FeedbackQrButton`。

## 6. 前端 P0 可用性与生产回归修复（`src/`）

1. **修订号死路自愈**：`App.tsx` 重开设置弹窗（`opened` 从 `false -> true`）以及线路/模型操作遇到后端 `settings_revision` 冲突时，调用已有“重载并三方合并”流程刷新最新修订号，冲突时自动重试一次变更。
2. **模型同步可中断退出**：上游同步挂起期间允许点击取消、按 `Esc` 或关闭弹窗，依靠已有会话号丢弃迟到响应，不再死锁整个控制台。
3. **浅色模式强调色回归修复**：在 `src/styles.css` 增加独立 `[data-theme="light"]` 块仅重设语义变量（不覆盖 `:root`/`:host` 上的 `--studio-accent` 四色切换机制），消除页头苹果蓝开关与行内青玉绿开关分裂。
4. **官方账号页 `padding: 0` 回归修复**：提高 `src/styles.models.css` 中 `.route-tab-pane-accounts` 选择器特异性，恢复正常内边距。
5. **线路表额度与冷却随页加载**：解除 `src/ModelSection.tsx` 中 `OfficialAccountsPanel` 仅在切换到「官方账号」标签时才拉取额度/冷却的限制，保证默认打开「线路与模型」即直接显示官方剩余额度条与冷却状态。
6. **Shadow DOM 校验聚焦修复**：将 `src/ModelSection.tsx` 中失败表单聚焦从 `document.querySelector` 改为基于表单容器 `ref.current.querySelector`。
7. **插件线路编辑防护 & 空名称提示修复**：识别 `pluginOwnerId` 将插件托管线路结构字段设为只读/提示归属插件；线路名为空时通知文案回退短名称避免出现「线路「」已保存」；同步删除 `ModelSection.tsx` 不可达的旧 `"models"` 编辑分支和 `OfficialAccountsPanel.tsx` 永不触发的 3 个本地兜底确认弹窗。
8. **同步支持后端脱敏与存储清理取消确认**：确保前端表单兼容清空后的密钥字段；`useStorageCleanupController.ts` 只保留单个在途进度请求，取消时等待后端确认 `cancelled` 状态。
