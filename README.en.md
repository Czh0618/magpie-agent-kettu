# magpie-agent-kettu

简体中文: [README.md](./README.md) | **English**

Integrate **Kettu** into Magpie as a pure-proxy agent with no locked default model, using isolated config directories and symlinked shared assets so Claude Code and Codex inside Kettu are attributed under `Kettu` in Live Routing and Usage while coexisting cleanly with terminal-native `Claude Code` and `Codex`.

## 1. Architecture

- **Pure proxy with no default model**: The plugin sets `id` to `"kettu-app"` (avoiding Magpie 0.1.6996's reserved built-in client ID `"kettu"`), keeps the display name `Kettu`, and omits `ua`, `model`, and `effort`. Magpie compiles it as a `provider` pure-proxy toggle—no default LLM dropdown appears on the Agents page, so Kettu retains full model selection.
- **Isolated directories + symlinked shared assets**:
  - `agent.js` manages only `~/.kettu/claude-config/settings.json`, writing only `env.ANTHROPIC_BASE_URL` (`/agent/kettu`) and `env.ANTHROPIC_AUTH_TOKEN`, without interfering with built-in `Claude Code` (`~/.claude/settings.json`).
  - `sync-kettu-homes.py` safely symlinks shared rules, skills, plugins, hooks, and related assets into `~/.kettu/claude-config/` and `~/.kettu/codex-home/` (explicitly skipping SQLite databases, lock files, and daemon/IPC state directories).
- **Unified attribution and icon**: Requests through Claude Code's `/agent/kettu` and Codex's `/agent/kettu/backend-api/codex` and `/agent/kettu/v1` all match Magpie's built-in `"kettu"` client attribution and default fox icon (with the full 64×64 PNG data URI inlined in `agent.js`).
- **Built-in sub-second live usage reporting (`v0.2.0`)**: Registers `index.mjs` + `usage-reporter.mjs` via `package.json`'s `"main": "./index.mjs"` inside Magpie's Bun plugin host, starting and stopping automatically with Magpie and reading `~/.kettu/agents/antigravity~*/.gemini/*/conversations/*.db` directly—eliminating Kettu `usage.db`'s 10-minute polling lag and external macOS `launchd` setup.

## 2. Initialize & Refresh Isolated Homes

Use the bundled idempotent script to initialize or refresh the isolated directories (pass `--dry-run` first to preview; it never modifies `~/.claude/*`, `~/.codex/*`, or `~/.claude.json`, and never prints secrets):

```bash
python3 ./sync-kettu-homes.py --dry-run
python3 ./sync-kettu-homes.py
```

The script:
- Generates `~/.kettu/claude-config/settings.json` (preserving existing plugins, hooks, and permissions; removing top-level `model` and any non-string corrupted model env keys; rewriting `ANTHROPIC_BASE_URL` to `<root>/agent/kettu`) and copies `~/.claude.json` if not yet present;
- Generates `~/.kettu/codex-home/config.toml` (rewriting `openai_base_url` and `base_url` gateway prefixes to `/agent/kettu`, keeping `model_catalog_json` pointed at `~/.codex/magpie-models.json`, and adding matching `[hooks.state."..."]` trust sections for the new path).

## 3. Kettu Directory Setup

The config directories on Kettu's default `Claude Code` and `Codex` rows are read-only. Go to `Settings › Agents › + Add Agent`, create two custom agent instances, and point them to the isolated directories:

- Custom **Claude Code** instance → `~/.kettu/claude-config`
- Custom **Codex** instance → `~/.kettu/codex-home`

## 4. Magpie Setup & Verification

1. Install from GitHub (recommended), or locally from the repository root for development:

   ```bash
   # Recommended (GitHub)
   /Applications/magpie.app/Contents/MacOS/magpie plugin add github:Czh0618/magpie-agent-kettu

   # Local development (run from the repository root)
   /Applications/magpie.app/Contents/MacOS/magpie plugin add "$(pwd)"
   ```

2. On Magpie's Agents page, enable both built-in `Claude Code` and `Kettu` (they manage separate config files and run side by side with zero conflict).
3. Verify three places:
   - The Agents page shows the `Kettu` row with the fox icon and **no** default LLM model dropdown;
   - After sending one Claude Code message and one Codex message in Kettu, the left side of the Live Routing graph shows `Kettu` for both;
   - The Usage page Agent dropdown shows the `Kettu` category with its default icon (applies to new requests only), while running `claude` / `codex` directly in the terminal stays under its original category.

## 5. Live Usage Reporting for Standalone Kettu Antigravity (`antigravity~*`)

### Default: Built-in Bun Plugin Host Reporter (`v0.2.0`, Recommended)

Starting in **`v0.2.0`**, live reporting is built right into the plugin entry point (`index.mjs` + `usage-reporter.mjs`):

- **Zero external setup**: Starts and stops automatically with Magpie as a global singleton with zero third-party dependencies (uses only `bun:sqlite` and Node built-ins)—**no macOS `launchd` job required**.
- **Direct real-time reads**: Watches and reads `~/.kettu/agents/antigravity~*/.gemini/*/conversations/*.db` directly in read-only mode (with `immutable=1` fallback for closed WAL DBs), bypassing Kettu `usage.db`'s 10-minute timer. Uses `stat` signature caching to avoid reopening unchanged DBs and briefly defers fresh steps (< 10s) whose `gen_metadata` has not flushed yet so `ttft_ms` / `ms` / `flow_ms` arrive intact.
- **Attribution & idempotency**: Reports `agent: "kettu"`, `provider: "antigravity"`, `providerAccount: <agent_id>`, splits `effort`, writes `req`/`served` (omits `reasoning` because `outputTokens` already includes thinking tokens, and omits `cost` so Magpie prices automatically), uses deterministic `rid: "kettu-agy:antigravity:<session_id>:<step_idx>"`, and shares `~/.kettu/magpie-agy-usage-state.json` (`0o600`).
- **Gateway origin resolution**: Checks explicit `gatewayUrl` → `MAGPIE_GATEWAY` env var → `env.ANTHROPIC_BASE_URL` in `~/.kettu/claude-config/settings.json` → `http://127.0.0.1:3425`, accepting loopback `http://` origins only.

> [!IMPORTANT]
> **Upgrading from `v0.1.x`**: If you previously installed the external `launchd` reporter, unload it after upgrading to `v0.2.0`:
>
> ```bash
> launchctl bootout gui/$(id -u)/com.local.magpie-kettu-usage
> rm -f ~/Library/LaunchAgents/com.local.magpie-kettu-usage.plist
> ```

### Optional Offline Tooling: `report-kettu-agy-usage.py` & `com.local.magpie-kettu-usage.plist`

The repository still keeps the Python script and `launchd` template for manual offline backfill or troubleshooting (reads `source = 'log' AND agent_id LIKE 'antigravity~%'` from `~/Library/Application Support/Kettu/state/usage.db`):

```bash
# Manual preview and run (from the repository root)
python3 ./report-kettu-agy-usage.py --dry-run
python3 ./report-kettu-agy-usage.py --verbose
```

If you still want an external `launchd` job (not recommended alongside the built-in `v0.2.0` reporter):

```bash
sed -e "s|__HOME__|$HOME|g" -e "s|__REPO_DIR__|$(pwd)|g" ./com.local.magpie-kettu-usage.plist > ~/Library/LaunchAgents/com.local.magpie-kettu-usage.plist
plutil -lint ~/Library/LaunchAgents/com.local.magpie-kettu-usage.plist
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.local.magpie-kettu-usage.plist
```

- **Double-counting safeguards**: Both the built-in reporter and the offline script share the same deterministic `rid` format and `~/.kettu/magpie-agy-usage-state.json` state file, and collect only standalone `antigravity~*` instances (excluding Claude Code, Codex, and regular direct instances routed through Magpie's gateway).

## 6. One-Click Rollback

1. Unload the `launchd` usage reporter (if installed):

   ```bash
   launchctl bootout gui/$(id -u)/com.local.magpie-kettu-usage
   rm -f ~/Library/LaunchAgents/com.local.magpie-kettu-usage.plist
   ```

2. In Kettu under `Settings › Agents`, disable or remove the custom agent instances pointing to `~/.kettu/claude-config` and `~/.kettu/codex-home`.
3. Disconnect `Kettu` in Magpie and remove the plugin (check `magpie plugin list` first if the name differs):

   ```bash
   /Applications/magpie.app/Contents/MacOS/magpie plugin rm magpie-agent-kettu
   ```

4. If you want to clean up the isolated directories, first confirm there are no session records you need to keep, then manually remove `~/.kettu/claude-config` and `~/.kettu/codex-home` (original `~/.claude/*` and `~/.codex/*` files are never modified).
