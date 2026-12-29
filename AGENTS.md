# AGENTS.md

## 本地插件约束

- 所有本地插件均在仓库根目录的 `plugins/` 下开发；本地插件源码、配置和构建产物不得提交到 Git，也不得使用强制添加绕过忽略规则。
- 不得为了落实此约束删除或改写已有用户数据；已被跟踪的内容应先说明情况，再按用户授权处理。
- SDK、源码模板、Skill 和公共文档应纳入版本控制；不得扩大忽略范围使这些资源被排除。
- 开发并交付具体插件时，先检查 macOS 和 Windows 的构建工具链并分别构建；无法实际构建的平台须说明限制并提供可复现命令，不得将检查通过视为构建完成。
- 安装包放入当前用户实际桌面目录下以插件名称命名的文件夹，缺失时创建；文件名区分平台、架构与版本，同名已存在时使用新文件名，不覆盖已有产物。开发规范调整本身不要求创建业务插件或安装包。

## 文档约束

- 两份文档各有侧重：`README.md` 回答使用者能做什么，`INTERNAL_DEVELOPMENT.md` 回答维护者现有功能如何实现。
- `README.md` 以简短的功能介绍为主，每项通常一句话，覆盖控制台和 Codex 页面内的主要能力；仅补充必要的使用方式与注意事项，不展开操作细节、界面布局或异常处理分支。
- `README.md` 不写构建命令、发布流程、依赖版本、端口、协议、数据库结构、文件路径、内部模块名或实现原理；保留必要的第三方声明。
- `INTERNAL_DEVELOPMENT.md` 按功能或模块概括当前实现，只保留核心流程、关键依赖和必要的安全与兼容边界，不逐项罗列函数、字段、参数或代码细节。
- 两份文档均不作更新日志：不追加日期流水、版本改动、修复经过、测试结果、性能测量记录或待实施方案；历史信息交由 Git 保存。
- 功能调整时直接改写对应段落，合并重复内容并删除过时描述，不在文末不断追加说明，也不把从 README 删去的细节全部搬入内部文档。
- 优先使用简短、自然的中文，直接说明能力、流程或限制；删除背景铺垫、宣传用语、重复解释和无关示例，避免写成完整操作手册或开发发布手册。
- README 每项功能原则上只写一句话，不在一句中堆叠子功能；新增能力优先并入已有分类，只有独立的主要能力才新增条目。
- 内部文档每个条目只说明一个核心机制或必要边界；不记录按钮位置、字段清单、精确重试序列、逐步回退过程及单次兼容修复细节，这些内容留在代码、测试或 Git 历史中。
- 修复缺陷和调整实现不自动增加文档篇幅。只有用户可见能力、核心流程或安全兼容边界发生变化时，才改写对应说明；默认替换旧内容，不追加补丁式说明。
- 新增句子前判断：删去它是否会影响使用者选择功能，或维护者理解核心实现与风险？若不会，则不写。安全限制、数据存储风险和第三方声明不得为了缩短篇幅而删除。
- 完成后通读两份文档，删除重复和过时内容，检查每个长段落能否继续压缩；除新增独立主要功能或必要边界外，不增加条目或段落。

## 前端验证

- 类型检查用 `pnpm check`，脚本测试用 `pnpm test:js`，控制台与请求日志页打包用 `pnpm vite:build`。
- 根目录 `index.html` 不是控制台入口；本地预览需用临时页面加载 `src/main.tsx`（开发模式自动使用 Mock 数据，`?embedded` 预览弹窗形态），预览页不提交。

## 编译后缓存与临时产物清理

- 每次在仓库内完成 Rust 编译、测试或打包发布（包括 `cargo build` / `cargo test` / `pnpm run build` / `scripts/update-and-build.ps1` 及 `.build-tools/` 下的构建脚本）后，必须自动检查并清理以下三个目录，防止 Windows GNU 调试符号与历史增量缓存持续膨胀：
  - `.build-tools/codey-skill-links-tools-20261004/cargo/build/codey/`
  - `target/`
  - `.build-tools/updater/checkout/target/debug/`
- 若单次任务包含连续多步编译与测试，在该任务全部编译、测试及交付验证完成后统一执行一次检查与清理即可，避免中间反复全量重编，但结束前不得遗漏。
- 清理 `target/` 前，先确认本次所需的最终产物（如 `codey.exe`、`codey-fastctx.exe`、安装包等）已验证并复制/交付到目标输出目录（如 `.build-tools/updater/releases/<版本目录>/` 或用户指定目录）；若构建产物仅存于 `target/release/` 且尚未另行交付，需先完成交付或向用户确认后再清理。
- 清理前确认无正在运行的 `cargo` / `rustc` 构建任务，并检查是否有进程正从待清理目录运行（如 `codey.exe`）；严禁强行终止正在运行的程序，遇文件占用时跳过占用项并如实告知用户。
- 严格限定清理范围：仅清理上述三个目录，严禁删除 `.build-tools/codey-skill-links-tools-20261004/` 下的编译工具链与依赖缓存（`rustup/`、`w64devkit/`、`nsis-3.11/`、`cargo/registry/`、`cargo/bin/` 及构建脚本），未经用户明确要求也不得删除 `.build-tools/updater/releases/` 中的已交付版本。
- 清理结束后，在最终回复中简明说明上述三个目录的检查与清理结果（已清理、原本不存在或因占用跳过）。

<!-- TRELLIS:START -->
# mini-trellis

This project uses mini-trellis as a memory layer. Working knowledge lives under `.trellis/`:

- `.trellis/spec/` — durable contracts (short markdown; read `index.md` first)
- `.trellis/research/` — cross-task research by recurring question (`<topic>.md`; `README.md` is not a topic)
- `.trellis/workspace/` — per-developer journals

Save project knowledge with `/mini-trellis:remember` (Claude/OpenCode), `/mini-trellis-remember` (Pi/OMP/Kiro/Antigravity/Droid/Trae/MiniMax Code), `$mini-trellis-remember` (Codex/ZCode), or the `mini-trellis-remember` skill (Cursor and DeepSeek Harness). Before proposing a design, changing existing behavior, or answering how this project does something, use the relevant project knowledge. If the current context is insufficient, check `.trellis/index.md` and open the entries that apply. Use `mini-trellis mem recall` when project documents may fill the remaining gap, or `--source history` for original dialogue. If evidence is still insufficient, try one query rewrite grounded in a project term. Stop when the evidence suffices, and skip lookup for unrelated work. Promote lasting boundaries into spec with `mini-trellis-update-spec`.

When the user confirms or corrects a project rule, save it through remember even without an explicit “remember” request, unless they ask not to save. An agreed future policy is recorded as agreed, not implemented. Save findings with evidence that another task can use for a specific decision. Questions, reviews, ordinary edits and unconfirmed proposals need no new record. New installs write notes without an automatic git commit; use `mini-trellis doctor` to check host wiring and `mini-trellis refresh --dry-run` before refreshing assets.

Keep one current rule in the document that already owns it. Preserve conditions with their rules: “when X, do not Y” must not become “never Y.” Unconfirmed scope, exceptions, and implementation choices stay open or are labeled as inference, not added to the contract.

For a confirmed update, use remember to edit the existing topic, verify the saved section once and finish. A journal entry is optional, including in older installations whose stock mini-memory guide required one. For the same event and outcome, link to the original entry as written. For a separate entry requested by the user or a new milestone worth dating, record it and check the entry/index row. Keep status, tests and next steps in the existing plan or report. Complete these authorized steps in the same turn without asking again between writes. Reuse returned file contents while unchanged instead of repeating reads. Journal-only success is not topic success; report partial writes accurately. New notes follow the requested or discussion language; updates preserve the document language.

For a memory-only update, reply with one short sentence linking the actual files updated; expand for conflicts or partial writes. In a development task, include the links briefly with the requested result. Update affected README/docs/spec/research descriptions, including stale implementation status, in the same turn as the code. This maintenance needs no separate remember request or new journal entry.

When recall excerpts already answer the question with source and qualifiers, cite them and stop. Expand only missing context; do not repeat a lookup or fall back to dialogue-only `search` merely to reconfirm sufficient evidence.

Use project knowledge or supply Markdown/text exports when working with earlier ZCode, Kiro, OMP, or MiniMax Code conversations. To organize selected past sessions or supplied exports into project knowledge, use `mini-trellis-session-insight`, update existing documents, and preserve sources.

mini-trellis does not create or drive tasks.

Managed by mini-trellis. Edits outside this block are preserved.
<!-- TRELLIS:END -->
