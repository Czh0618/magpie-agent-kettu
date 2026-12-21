# magpie-agent-kettu

**简体中文** | [English](./README.en.md)

将 **Kettu** 以无默认模型的纯代理方式接入 Magpie，并通过独立配置目录软链共享资产，使 Kettu 内的 Claude Code 与 Codex 统一归入 `Kettu` 的实时路由与用量分类，同时与终端原生 `Claude Code` / `Codex` 双绿灯零冲突。

## 1. 架构说明

- **无默认模型纯代理**：插件 `id` 为 `"kettu-app"`（避开 Magpie 0.1.6996 内置预留客户端 ID `"kettu"`），显示名仍为 `Kettu`，不声明 `ua`、`model` 与 `effort`。Magpie 将其编译为 `provider` 纯代理开关，智能体页不出现默认 LLM 下拉框，由 Kettu 自身选择模型。
- **独立目录 + 共享资产软链**：
  - `agent.js` 仅管理 `~/.kettu/claude-config/settings.json`，仅写入 `env.ANTHROPIC_BASE_URL`（`/agent/kettu`）与 `env.ANTHROPIC_AUTH_TOKEN`，与内置 `Claude Code`（`~/.claude/settings.json`）互不干扰。
  - `sync-kettu-homes.py` 为 `~/.kettu/claude-config/` 与 `~/.kettu/codex-home/` 安全软链共享规则、skills、plugins、hooks 等资产（跳过 SQLite、锁文件与 daemon/IPC 状态目录）。
- **统一归属与图标**：Claude Code 的 `/agent/kettu` 与 Codex 的 `/agent/kettu/backend-api/codex`、`/agent/kettu/v1` 均命中 Magpie 内置 `"kettu"` 客户端归属与默认狐狸图标（`agent.js` 内联完整 64×64 PNG data URI）。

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

1. 在仓库根目录安装或更新插件：

   ```bash
   /Applications/magpie.app/Contents/MacOS/magpie plugin add "$(pwd)"
   ```

2. 在 Magpie「智能体」页同时开启内置 `Claude Code` 与 `Kettu`（两者管理不同配置文件，可双绿灯共存）。
3. 三处验收：
   - 「智能体」页出现带 Kettu 狐狸头像的 `Kettu` 行，且**没有**默认 LLM 模型下拉框；
   - 在 Kettu 中分别发送一条 Claude Code 与 Codex 消息后，实时路由图左侧均显示 `Kettu`；
   - 「用量」页 Agent 下拉框出现 `Kettu` 分类及默认图标（仅对启用后的新请求生效），而终端直跑 `claude` / `codex` 仍归入原分类。

## 5. Kettu 独立 Antigravity (`antigravity~*`) 用量实时上报

对于 Kettu 内部独立运行、不经过 Magpie 网关的 Antigravity 实例（如 `antigravity~team`），可使用随插件提供的增量上报脚本将明细补录到 Magpie：

- **原理**：以只读 URI（`mode=ro`）读取 `~/Library/Application Support/Kettu/state/usage.db` 中 `source = 'log' AND agent_id LIKE 'antigravity~%'` 的记录，按 Magpie `parseReported` 协议映射到 `agent: "kettu"`、`provider: "antigravity"`、`providerAccount: <agent_id>`（自动拆分 `-xhigh`/`-high`/`-medium`/`-low`/`-minimal`/`-max`/`-ultra` 为 `effort`，同时写入 `req`/`served`，并在 `0 < cache_write_1h <= cache_write` 时携带 `cache_write_1h`），使用 `rid: "kettu-agy:<key>"` 分批 `POST` 至 `http://127.0.0.1:3425/v1/magpie/usage/requests`。对于待上报记录，脚本还会只读关联 `~/.kettu/agents/<agent_id>/.gemini/antigravity-cli/conversations/<session_id>.db` 中的 `ttftMs` 与 `streamingDurationMs`（兼容 `antigravity`/`antigravity-ide`/`antigravity-idea`），为 Magpie 补齐「首字耗时 / 耗时 / 速度 (tok/s)」。本地状态文件 `~/.kettu/magpie-agy-usage-state.json`（`0o600`）记录已上报键，并配合 `fcntl.flock` 防并发重入。
- **预览与手动测试**（在仓库根目录执行）：

  ```bash
  python3 ./report-kettu-agy-usage.py --dry-run
  python3 ./report-kettu-agy-usage.py --verbose
  ```

- **安装 / 卸载 `launchd` 自动同步**（监听 `usage.db` WAL 变更 + 30 秒兜底轮询，日志位于 `~/Library/Logs/magpie-kettu-usage.log`）：

  ```bash
  # 在仓库根目录渲染模板、校验并启动
  sed -e "s|__HOME__|$HOME|g" -e "s|__REPO_DIR__|$(pwd)|g" ./com.local.magpie-kettu-usage.plist > ~/Library/LaunchAgents/com.local.magpie-kettu-usage.plist
  plutil -lint ~/Library/LaunchAgents/com.local.magpie-kettu-usage.plist
  launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.local.magpie-kettu-usage.plist

  # 停止并卸载
  launchctl bootout gui/$(id -u)/com.local.magpie-kettu-usage
  rm ~/Library/LaunchAgents/com.local.magpie-kettu-usage.plist
  ```

- **防重复计数边界**：仅筛选 `source = 'log' AND agent_id LIKE 'antigravity~%'`（默认排除已走 Magpie 代理网关的 Claude Code、Codex 与普通直连实例），同时以确定性 `rid` 保证 Magpie 端幂等去重；若需验证服务端去重，可临时加 `--reset-state` 触发全量重投。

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
