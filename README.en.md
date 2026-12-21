# magpie-agent-kettu

简体中文: [README.md](./README.md) | **English**

Integrate **Kettu** into Magpie as a pure-proxy agent with no locked default model, using isolated config directories and symlinked shared assets so Claude Code and Codex inside Kettu are attributed under `Kettu` in Live Routing and Usage while coexisting cleanly with terminal-native `Claude Code` and `Codex`.

## 1. Architecture

- **Pure proxy with no default model**: The plugin sets `id` to `"kettu-app"` (avoiding Magpie 0.1.6996's reserved built-in client ID `"kettu"`), keeps the display name `Kettu`, and omits `ua`, `model`, and `effort`. Magpie compiles it as a `provider` pure-proxy toggle—no default LLM dropdown appears on the Agents page, so Kettu retains full model selection.
- **Isolated directories + symlinked shared assets**:
  - `agent.js` manages only `~/.kettu/claude-config/settings.json`, writing only `env.ANTHROPIC_BASE_URL` (`/agent/kettu`) and `env.ANTHROPIC_AUTH_TOKEN`, without interfering with built-in `Claude Code` (`~/.claude/settings.json`).
  - `sync-kettu-homes.py` safely symlinks shared rules, skills, plugins, hooks, and related assets into `~/.kettu/claude-config/` and `~/.kettu/codex-home/` (explicitly skipping SQLite databases, lock files, and daemon/IPC state directories).
- **Unified attribution and icon**: Requests through Claude Code's `/agent/kettu` and Codex's `/agent/kettu/backend-api/codex` and `/agent/kettu/v1` all match Magpie's built-in `"kettu"` client attribution and default fox icon (with the full 64×64 PNG data URI inlined in `agent.js`).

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

1. Install or update the plugin from the repository root:

   ```bash
   /Applications/magpie.app/Contents/MacOS/magpie plugin add "$(pwd)"
   ```

2. On Magpie's Agents page, enable both built-in `Claude Code` and `Kettu` (they manage separate config files and run side by side with zero conflict).
3. Verify three places:
   - The Agents page shows the `Kettu` row with the fox icon and **no** default LLM model dropdown;
   - After sending one Claude Code message and one Codex message in Kettu, the left side of the Live Routing graph shows `Kettu` for both;
   - The Usage page Agent dropdown shows the `Kettu` category with its default icon (applies to new requests only), while running `claude` / `codex` directly in the terminal stays under its original category.

## 5. Live Usage Reporting for Standalone Kettu Antigravity (`antigravity~*`)

For standalone Antigravity instances running inside Kettu that bypass Magpie's gateway (such as `antigravity~team`), the bundled incremental reporter backfills their per-call usage into Magpie:

- **How it works**: Opens `~/Library/Application Support/Kettu/state/usage.db` in read-only URI mode (`mode=ro`), queries rows matching `source = 'log' AND agent_id LIKE 'antigravity~%'`, and maps them per Magpie's `parseReported` contract to `agent: "kettu"`, `provider: "antigravity"`, and `providerAccount: <agent_id>` (splitting `-xhigh`/`-high`/`-medium`/`-low`/`-minimal`/`-max`/`-ultra` into `effort`, populating `req`/`served`, and including `cache_write_1h` only when `0 < cache_write_1h <= cache_write`), then `POST`s batches with `rid: "kettu-agy:<key>"` to `http://127.0.0.1:3425/v1/magpie/usage/requests`. For pending rows only, it also reads `ttftMs` and `streamingDurationMs` read-only from `~/.kettu/agents/<agent_id>/.gemini/antigravity-cli/conversations/<session_id>.db` (falling back across `antigravity`/`antigravity-ide`/`antigravity-idea`) so Magpie displays TTFT, duration, and speed (`tok/s`). Incremental progress is persisted in `~/.kettu/magpie-agy-usage-state.json` (`0o600`), guarded against concurrent runs with `fcntl.flock`.
- **Preview & manual test** (run from the repository root):

  ```bash
  python3 ./report-kettu-agy-usage.py --dry-run
  python3 ./report-kettu-agy-usage.py --verbose
  ```

- **Install / uninstall `launchd` auto-sync** (watches `usage.db` WAL changes with a 30-second fallback interval; logs to `~/Library/Logs/magpie-kettu-usage.log`):

  ```bash
  # Render the template from the repository root, lint, and start
  sed -e "s|__HOME__|$HOME|g" -e "s|__REPO_DIR__|$(pwd)|g" ./com.local.magpie-kettu-usage.plist > ~/Library/LaunchAgents/com.local.magpie-kettu-usage.plist
  plutil -lint ~/Library/LaunchAgents/com.local.magpie-kettu-usage.plist
  launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.local.magpie-kettu-usage.plist

  # Stop and uninstall
  launchctl bootout gui/$(id -u)/com.local.magpie-kettu-usage
  rm ~/Library/LaunchAgents/com.local.magpie-kettu-usage.plist
  ```

- **Double-counting safeguards**: Only rows matching `source = 'log' AND agent_id LIKE 'antigravity~%'` are selected (excluding Claude Code, Codex, and regular direct instances already routed through Magpie's gateway), and deterministic `rid` values guarantee server-side idempotent deduplication. Pass `--reset-state` temporarily if you want to replay all rows and verify server-side deduplication.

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
