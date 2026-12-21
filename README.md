# magpie-agent-kettu

**简体中文** | [English](./README.en.md)

将 **Kettu** 以无默认模型的纯代理方式接入 Magpie，并通过独立配置目录软链共享资产，使 Kettu 内的 Claude Code 与 Codex 统一归入 `Kettu` 的实时路由与用量分类，同时与终端原生 `Claude Code` / `Codex` 双绿灯零冲突。

## 1. 架构说明

- **无默认模型纯代理**：插件 `id` 为 `"kettu-app"`（避开 Magpie 0.1.6996 内置预留客户端 ID `"kettu"`），显示名仍为 `Kettu`，不声明 `ua`、`model` 与 `effort`。Magpie 将其编译为 `provider` 纯代理开关，智能体页不出现默认 LLM 下拉框，由 Kettu 自身选择模型。
- **独立目录 + 共享资产软链**：
  - `agent.js` 仅管理 `~/.kettu/claude-config/settings.json`，仅写入 `env.ANTHROPIC_BASE_URL`（`/agent/kettu`）与 `env.ANTHROPIC_AUTH_TOKEN`，与内置 `Claude Code`（`~/.claude/settings.json`）互不干扰。
  - `sync-kettu-homes.py` 为 `~/.kettu/claude-config/` 与 `~/.kettu/codex-home/` 安全软链共享规则、skills、plugins、hooks 等资产（跳过 SQLite、锁文件与 daemon/IPC 状态目录）。
- **统一归属与图标**：Claude Code 的 `/agent/kettu` 与 Codex 的 `/agent/kettu/backend-api/codex`、`/agent/kettu/v1` 均命中 Magpie 内置 `"kettu"` 客户端归属与默认狐狸图标（`agent.js` 内联完整 64×64 PNG data URI）。
- **内置秒级实时用量上报（`v0.2.0`）**：通过 `package.json` 的 `"main": "./index.mjs"` 接入 Magpie Bun 插件宿主（`index.mjs` + `usage-reporter.mjs`），随 Magpie 自动启停，直读 `~/.kettu/agents/antigravity~*/.gemini/*/conversations/*.db` 并秒级增量上报，无需依赖 Kettu `usage.db` 10 分钟定时扫描或外部 macOS `launchd`。

## 2. 初始化与刷新目录

使用随插件提供的幂等脚本初始化或刷新独立目录（可先加 `--dry-run` 预览，脚本不会修改 `~/.claude/*`、`~/.codex/*` 或 `~/.claude.json`，也不会打印任何密钥）：

```bash
python3 ./sync-kettu-homes.py --dry-run
python3 ./sync-kettu-homes.py
```

脚本会：
- 生成 `~/.kettu/claude-config/settings.json`（保留既有插件/hooks/权限配置，移除顶层 `model` 及非字符串的损坏模型 env 键，重写 `ANTHROPIC_BASE_URL` 为 `<root>/agent/kettu`）；若不存在则会拷贝一份 `~/.claude.json`；
- 生成 `~/.kettu/codex-home/config.toml`（重写 `openai_base_url` 与 `base_url` 网关前缀为 `/agent/kettu`，保留 `model_catalog_json` 指向 `~/.codex/magpie-models.json`，并补齐新路径对应的 `[hooks.state."..."]` 信任表段）。

## 3. Kettu 目录设置

Kettu 默认的 `Claude Code` 与 `Codex` 行配置目录为只读，请进入「设置 › 智能体 › `+ 添加智能体`」，分别新建两个自定义智能体实例并指向独立目录：

- 自定义 **Claude Code** 实例 → `~/.kettu/claude-config`
- 自定义 **Codex** 实例 → `~/.kettu/codex-home`

## 4. Magpie 操作与验收

1. 推荐直接从 GitHub 安装（也可在仓库根目录本地开发安装）：

   ```bash
   # 推荐（GitHub 安装）
   /Applications/magpie.app/Contents/MacOS/magpie plugin add github:Czh0618/magpie-agent-kettu

   # 本地开发安装（在仓库根目录执行）
   /Applications/magpie.app/Contents/MacOS/magpie plugin add "$(pwd)"
   ```

2. 在 Magpie「智能体」页同时开启内置 `Claude Code` 与 `Kettu`（两者管理不同配置文件，可双绿灯共存）。
3. 三处验收：
   - 「智能体」页出现带 Kettu 狐狸头像的 `Kettu` 行，且**没有**默认 LLM 模型下拉框；
   - 在 Kettu 中分别发送一条 Claude Code 与 Codex 消息后，实时路由图左侧均显示 `Kettu`；
   - 「用量」页 Agent 下拉框出现 `Kettu` 分类及默认图标（仅对启用后的新请求生效），而终端直跑 `claude` / `codex` 仍归入原分类。

## 5. Kettu 独立 Antigravity (`antigravity~*`) 实时用量上报

### 默认方式：`v0.2.0` 内置 Bun 插件宿主实时上报（推荐）

从 **`v0.2.0`** 起，实时上报已内置在插件主入口（`index.mjs` + `usage-reporter.mjs`）中：

- **即装即用**：安装插件后随 Magpie 自动启停（全局单例，零第三方依赖，仅使用 `bun:sqlite` 与 Node 标准库），**不再需要 macOS `launchd` 外部定时任务**。
- **秒级直读**：直接以只读方式（含已关闭 WAL 数据库 `immutable=1` 回退）监听并读取 `~/.kettu/agents/antigravity~*/.gemini/*/conversations/*.db`（跳过 Kettu `usage.db` 的 10 分钟定时扫描），通过 `stat` 签名缓存避免重复打开未变化的 `.db`；对刚产生且 `gen_metadata` 尚未落盘的步骤短时暂缓（10s 内），落盘后连同 `ttft_ms` / `ms` / `flow_ms` 一并补齐上报。
- **口径与幂等**：`agent: "kettu"`、`provider: "antigravity"`、`providerAccount: <agent_id>`，拆分 `effort` 并写入 `req`/`served`（不写 `reasoning` 以避免重复统计 thinking tokens，不写 `cost` 交由 Magpie 自动计价），确定性 `rid: "kettu-agy:antigravity:<session_id>:<step_idx>"`，与 `~/.kettu/magpie-agy-usage-state.json`（`0o600`）无缝兼容。
- **网关地址解析**：按 `gatewayUrl` 参数 → `MAGPIE_GATEWAY` 环境变量 → `~/.kettu/claude-config/settings.json` 的 `env.ANTHROPIC_BASE_URL` → `http://127.0.0.1:3425` 顺序取值，且仅允许 loopback `http://` 地址。

> [!IMPORTANT]
> **从 `v0.1.x` 升级提醒**：如之前已安装过外部 `launchd` 上报任务，升级到 `v0.2.0` 后请卸载它以免重复运行：
>
> ```bash
> launchctl bootout gui/$(id -u)/com.local.magpie-kettu-usage
> rm -f ~/Library/LaunchAgents/com.local.magpie-kettu-usage.plist
> ```

### 可选离线工具：`report-kettu-agy-usage.py` 与 `com.local.magpie-kettu-usage.plist`

仓库仍保留 Python 脚本与 `launchd` 模板作为离线补录 / 手动排查工具（读取 `~/Library/Application Support/Kettu/state/usage.db` 中 `source = 'log' AND agent_id LIKE 'antigravity~%'`）：

```bash
# 手动预览与上报（在仓库根目录执行）
python3 ./report-kettu-agy-usage.py --dry-run
python3 ./report-kettu-agy-usage.py --verbose
```

如确需使用外部 `launchd` 定时任务（不推荐与 `v0.2.0` 内置上报同时长期运行）：

```bash
sed -e "s|__HOME__|$HOME|g" -e "s|__REPO_DIR__|$(pwd)|g" ./com.local.magpie-kettu-usage.plist > ~/Library/LaunchAgents/com.local.magpie-kettu-usage.plist
plutil -lint ~/Library/LaunchAgents/com.local.magpie-kettu-usage.plist
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.local.magpie-kettu-usage.plist
```

- **防重复计数边界**：内置上报与离线脚本共享同一套确定性 `rid` 格式与 `~/.kettu/magpie-agy-usage-state.json` 状态文件，且仅采集 `antigravity~*` 独立实例（排除已走 Magpie 代理网关的 Claude Code、Codex 与普通直连实例）。

## 6. 一键回滚步骤

1. 卸载 `launchd` 用量上报任务（如已安装）：

   ```bash
   launchctl bootout gui/$(id -u)/com.local.magpie-kettu-usage
   rm -f ~/Library/LaunchAgents/com.local.magpie-kettu-usage.plist
   ```

2. 在 Kettu「设置 › 智能体」中停用或移除指向 `~/.kettu/claude-config` 与 `~/.kettu/codex-home` 的自定义智能体实例。
3. 在 Magpie 中断开 `Kettu`，并移除插件（如名称不同先用 `magpie plugin list` 确认）：

   ```bash
   /Applications/magpie.app/Contents/MacOS/magpie plugin rm magpie-agent-kettu
   ```

4. 如需清理独立目录数据，确认无需要保留的会话记录后再手动移除 `~/.kettu/claude-config` 与 `~/.kettu/codex-home`（原 `~/.claude/*` 与 `~/.codex/*` 全程未改动）。
