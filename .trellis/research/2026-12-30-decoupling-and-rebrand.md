# 2026-12-30 彻底剥离上游、AGPL 合规、数据迁移、新品牌命名与国际 SemVer 方案

> 基于 `5cfa10761` 四模型（Fable 5.2 Max、Opus 5.6 Max、Carbon High、Neon Extra）联合只读审计 + 实机验证汇总（GPT-6.3 Astra Max 完成 Skydive 6 文件恢复后因本地 26958 路由令牌轮换 401 中断）。

## 一、比改名更紧急的 4 个底线发现

1. **AGPL-3.0-only 合规红线（Opus 5.6 Max 重大发现）**：
   - `vendor/CodeyRuntime` 源自 `BigPizzaV3/CodexPlusPlus`（AGPL-3.0-only），仓库缺少版权署名；
   - `vendor/CodeyRuntime/assets/plugin-marketplaces/openai-curated-remote.zip`（6.81 MB）编进了 **6 个标注 `Proprietary` 的专有插件**（含禁止向组织外再分发条款），与 AGPL-3.0-only 二进制分发直接冲突——必须物理删除并移除 `build.rs` 静态嵌入，再补全 `NOTICE` / `THIRD_PARTY_NOTICES.md` 与 `PROVENANCE.md`；
   - 根目录 `index.html` 是从 OpenAI ChatGPT/Codex 提取的专有 HTML 快照，全仓无引用，应立即删除。
2. **凭据与数据迁移红线（严防丢号与误删）**：
   - 官方账号、SIWC 凭据、第三方线路密钥的主体在 **`%APPDATA%\Codey\Codey\config`**（配置根，须同卷原子迁移，不可双份并发刷新令牌），而非仅在 `~/.codex-session-delete`（状态根，Codex++ 仍在共用，须按白名单搬迁并同步搬 SQLite `-wal`/`-shm`）；
   - 本机注册表 `InstallLocation` 为 `H:\Codex\Codey`（源码父目录），任何迁移或卸载逻辑**严禁递归删除旧安装目录**；
   - 迁移须在获取新旧双单实例互斥体（`Local\<Brand>.Desktop` + `Local\Codey.Desktop`）之后、加载状态之前执行，先完成活动 `codex-lease.json` 恢复。
3. **写进历史/外部契约的标识必须永久冻结（不能盲目全局替换）**：
   - 冻结不改：`codey_router` / `codey_router_remote`、`codey-official-account*`、`codey-summary-v1:`、`~/.codex/codey-session-models/`、`.codey-message-delete-tombstones-v1`、`codey_explorer` 等子代理角色名、`codey_ns__`/`codey_custom__` 工具前缀；
   - 写新认旧：`x-<brand>-*` + 永久过滤 `x-codey-*`、`<brand>_plugin_entry_v1` + 回退 `codey_plugin_entry_v1`、`.<brand>-plugin` + 兼容 `.codey-plugin`、新旧 `localStorage` 偏好键、`codeyUpdatePolicy` 等 serde alias；
   - 先换错误码再改名：前端 `settingsRevision.ts` 正则匹配「Codey 设置已被其他操作更新…」，改名前必须先改为后端结构化错误码，防止冲突自愈静默失效！
4. **本地外部 CLI / Trellis 401 根因**：
   - P0 将 `router-token` 改为每次启动随机生成后，外部静态读取 `codey_cli` 表的客户端（如 T3 Code Codex driver、Trellis `auto-account.mjs`）在重启新二进制后会遇 401；需在主程序启动时同步刷新本机受控 `codey_cli` 配置或提供受控本机发现机制。

## 二、残留上游耦合清除清单（拍板新名后按 Phase A → B → C 落地）

- **Phase A（与名字无关，立即可拆）**：删除 `openai-curated-remote.zip`（6.81 MB）、`docs/assets/*`（1.16 MB）、根目录专有 `index.html`、`scripts/update-and-build.ps1` / `更新并编译Codey.cmd` / `scripts/prepare-local-release.mjs` / `scripts/prepare-release-version.mjs` / `scripts/release-policy.d.mts`、前端 `useAppUpdates.ts` 中的云端 `rollback`/`publishId`/`policyId` 死代码；替换为纯本地自研 `scripts/build-local.ps1`；补齐 `NOTICE`（含 `SuperGness/codey` 与 `BigPizzaV3/CodexPlusPlus` AGPL 署名）；修复 `build-desktop.yml` 根 `latest.json` 写入；决定 `olem_manager` 去留（建议移除在线下载 `SuperGness/olem`，保留旧配置退役清理）。
- **Phase B（新品牌落地）**：`vendor/CodeyRuntime` 迁入 `crates/<brand>-runtime-core`，抽离 `brand` 与 `legacy` 常量模块，把修订冲突判断改为错误码，重绘整套独立品牌图标（告别 OpenAI 花结 + 蓝色 Y），重写 `<Brand>.nsi`（删除 `!define VERSION "0.1.0"` 静默回退与 FastCtx/Olem/ComputerUse 遗留宏）、macOS Bundle ID（告别 `com.codey.codex-fixer`）、`ProductName`/`FileDescription` 与全部 UI/后端/脚本品牌外壳。
- **Phase C（平滑迁移与 `v1.0.0` 发版）**：实现双根迁移（配置根原子迁移 + 状态根白名单搬迁 + `localStorage` 迁移读）、新旧互斥体防互杀、旧仓库清理或新建净史仓库（清除历史中的专有 zip 与 `v1.6.11` / `co5er-v*` 倒挂标签），经 `v1.0.0-beta.1` → `v1.0.0-rc.1` 演练后发布 **`v1.0.0`**。

## 三、经实时撞车核查筛选后的新命名决赛榜

（已淘汰高星撞车词：`Vane` 3.8 万★ AI 搜索引擎、`Rota` 787★ AI 代理轮换、`Turnstone` 2.1k★ Agent 平台、`Switchyard` NVIDIA NeMo、`Patchbay`、`Swivel`、`Dial` 等）

| 排名 | 候选名 | 二进制 / 仓库 | 核心意象与定位 | 核查结论 |
| :---: | :--- | :--- | :--- | :--- |
| **1** | **Korsa**（科萨） | `korsa` / `Co5er/korsa` | Core + Corsa（核心航道），5 字母 2 音节国际旗舰感，图标几何分叉 K | GitHub / crates.io 零同名独立软件，全链路标识符极优雅 |
| **2** | **Turnplate**（转台） | `turnplate` / `Co5er/turnplate` | 铁路转车台（换道不停机）+ Turn（对话轮次）+ 工作台底盘 | npm/crates.io/PyPI 全空，`.dev/.app/.io` 空闲，同赛道零撞名 |
| **3** | **Ruta**（路塔） | `ruta` / `Co5er/ruta` | 多语种「线路」直意，中文「路塔」（线路塔台），4 字母极简 | GitHub 同名最高 38★ 且不同赛道，crates.io 空闲 |
| **4** | **Railshift**（轨切） | `railshift` / `Co5er/railshift` | 「多路并轨，无感换道」，道岔双轨 16px 图标辨识度拉满 | GitHub / crates.io 在 AI 代理与桌面工具领域零撞车 |
| **5** | **Muxon**（多路粒子） | `muxon` / `Co5er/muxon` | Mux（多路复用）+ `-on` 粒子词尾，纯技术造词 | 全球包管理器与商标碰撞风险最低 |
| **6** | **Sidehelm**（副舵） | `sidehelm` / `Co5er/sidehelm` | 贴身伴行掌舵 Codex 路由与扩展，半幅舵轮图标 | 零精确同名冲突 |
| **7** | **Wayplate**（途盘） | `wayplate` / `Co5er/wayplate` | 线路 + 底盘纯造词，商标独占性极高 | GitHub 同名仓库为 0 |

## 四、国际标准 SemVer 2.0.0 规范

- **起始版本**：新品牌全新起算 **`1.0.0`**（先发 `1.0.0-beta.1` → `1.0.0-rc.1` 演练迁移，零回归后签发 `v1.0.0`）；删除/归档历史 `v1.6.11` 与 `co5er-v*` 避免版本倒挂。
- **单一事实源**：废除构建期动态注入版本（`prepare-local-release.mjs` / `prepare-release-version.mjs`），以 `Cargo.toml` / `package.json`（或根 `VERSION`）同步写入并接入 `pnpm check` 与 CI 强校验；NSIS 缺 `/DVERSION` 直接 `!error`；插件 SDK 保持独立版本与整数 `ABI_VERSION`。
- **升级边界**：破坏配置/数据迁移、插件 C ABI、公共路由契约或移除 B 类兼容层升 `MAJOR`；向后兼容新功能升 `MINOR`；缺陷修复与 Codex 宿主适配升 `PATCH`。
