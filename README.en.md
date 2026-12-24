# magpie-agent-kettu

简体中文: [README.md](./README.md) | **English**

Unofficial Magpie plugin integrating **Kettu** with a pure-proxy Agents-page toggle, unified Live Routing and Usage attribution for Claude Code and Codex, and built-in real-time usage reporting for standalone Kettu Antigravity instances.

## 1. Features

- **Pure proxy with no default model**: Adds a `Kettu` toggle on Magpie's Agents page without a default LLM dropdown—Kettu keeps full model selection and coexists cleanly with terminal-native `Claude Code` and `Codex`.
- **Isolated config directories + shared symlinks**: Prepares `~/.kettu/claude-config` and `~/.kettu/codex-home`, automatically symlinks shared rules, skills, plugins, and hooks, and routes traffic through `/agent/kettu` under unified `Kettu` routing and usage attribution.
- **Built-in real-time usage reporting**: Starts and stops automatically with Magpie with zero extra setup; watches `~/.kettu/agents/antigravity~*/.gemini/*/conversations/*.db` read-only, fills in canonical model names, `effort`, TTFT, and generation speed, and dynamically learns new models and reasoning efforts.
- **Responses tool-call ID sanitization**: Bundles `hooks.mjs` (`onRequest` gateway hook) to deterministically normalize non-standard `function_call` / `custom_tool_call` item IDs to `fc_` / `ctc_` prefixes with collision avoidance when resuming sessions across models, preventing upstream `400 invalid_id_prefix` errors.

## 2. Quick Start

### Step 1: Install and enable the plugin

Search for and install **Kettu Bridge** (`magpie-agent-kettu`) under `Plugins › Discover` in Magpie, or run:

```bash
# macOS (recommended via npm)
/Applications/magpie.app/Contents/MacOS/magpie plugin add magpie-agent-kettu

# Or from GitHub
/Applications/magpie.app/Contents/MacOS/magpie plugin add github:Czh0618/magpie-agent-kettu

# Windows PowerShell / when magpie is on PATH
magpie plugin add magpie-agent-kettu
```

> [!TIP]
> **If you only need usage tracking for standalone Kettu Antigravity instances (such as `antigravity~team`), Step 1 is all you need**—live reporting runs automatically with Magpie. Continue to Steps 2–3 to also route Kettu's Claude Code and Codex under `Kettu`.

### Step 2: Initialize isolated Kettu config directories (for Claude Code / Codex coexistence)

Run the bundled sync script directly. Codex sync requires Python 3.11+ or the `tomli` package on older versions. To select a gateway explicitly, append the same option to both commands, for example `--gateway-url http://127.0.0.1:4567`.

```bash
# macOS
python3 ~/.config/magpie/plugins/node_modules/magpie-agent-kettu/sync-kettu-homes.py --dry-run
python3 ~/.config/magpie/plugins/node_modules/magpie-agent-kettu/sync-kettu-homes.py
```

```powershell
# Windows (PowerShell)
python "$env:USERPROFILE\.config\magpie\plugins\node_modules\magpie-agent-kettu\sync-kettu-homes.py" --dry-run
python "$env:USERPROFILE\.config\magpie\plugins\node_modules\magpie-agent-kettu\sync-kettu-homes.py"
```

The script generates `~/.kettu/claude-config/settings.json` and `~/.kettu/codex-home/config.toml` and shares rules, skills, plugins and hooks. Repeated runs preserve existing Kettu fields and fill missing fields from the source. Rebuilding TOML tables normalizes formatting and removes comments. Claude prefers the existing Kettu gateway and imports credentials only from the same origin. Codex adds `/agent/kettu` to the top-level `openai_base_url` and Magpie provider when they match the specified gateway. On Windows, directories fall back to NTFS junctions and files to hardlinks or tracked copies.

When the destination URL is empty and you omit `--gateway-url`, Claude sync can inherit a local port from `/agent/claude`, `/agent/claude-code`, `/agent/claude_code`, or `/agent/kettu`. Specify custom Codex ports explicitly.

On upgrade, the script recognizes hardlinks that still point to their source. On Windows it also tracks legacy copies whose contents and modification times match the source. It preserves other unverified files and reports conflicts.

### Step 3: Add custom agent instances in Kettu and enable the toggle

1. Open `Settings › Agents › + Add Agent` in Kettu and create two custom instances (directories on the default rows are read-only):
   - Custom **Claude Code** → `~/.kettu/claude-config`
   - Custom **Codex** → `~/.kettu/codex-home`
2. On Magpie's Agents page, enable both built-in `Claude Code` and `Kettu` (they manage separate files and run side by side cleanly).

## 3. Verification

1. The Agents page displays the `Kettu` row with its fox icon and **no** default LLM model dropdown.
2. Sending messages from Kettu shows `Kettu` on the left side of Magpie's Live Routing graph (terminal-native `claude` / `codex` keep their original categories).
3. The Usage page groups Claude Code / Codex and `antigravity~*` real-time entries—including TTFT and speed (`tok/s`)—under `Kettu`.

## 4. How It Works & Safety

- **Routing**: `agent.js` (with plugin `id: "kettu-app"` to avoid Magpie's reserved built-in ID `"kettu"`) manages only the `/agent/kettu` base URL and auth token in `~/.kettu/claude-config/settings.json` without locking a default model.
- **Request hook**: `hooks.mjs` registers an async Magpie `onRequest` gateway hook that deterministically normalizes invalid or colliding `function_call` / `custom_tool_call` item IDs while keeping `call_id` and all restricted gateway fields intact, using a zero-rewrite fast path when requests are already valid.
- **Real-time usage reporting**: `index.mjs` and `usage-reporter.mjs` run inside Magpie's built-in Bun plugin host (zero third-party dependencies, using only `bun:sqlite` and Node built-ins). They read `conversations/*.db` strictly read-only (with `immutable=1` fallback for closed WAL databases), report exclusively to the local loopback Magpie gateway (`POST /v1/magpie/usage/requests`), and stay idempotent via deterministic `rid` keys and `~/.kettu/magpie-agy-usage-state.json` (`0o600`).
- **Safety**: Never modifies `~/.claude/*`, `~/.codex/*`, or Kettu application files, and never logs or uploads secrets.
- **Platform support**: Verified end-to-end on macOS; Windows paths and fallback logic are adapted (pending verification on a physical Windows machine).

## 5. Uninstall & Rollback

1. In Kettu under `Settings › Agents`, disable or remove the custom instances pointing to `~/.kettu/claude-config` and `~/.kettu/codex-home`.
2. Disconnect `Kettu` in Magpie and remove the plugin:

   ```bash
   # macOS
   /Applications/magpie.app/Contents/MacOS/magpie plugin rm magpie-agent-kettu

   # Windows PowerShell / when magpie is on PATH
   magpie plugin rm magpie-agent-kettu
   ```

3. If you want to clean up the isolated directories, first confirm there are no session records you need to keep, then manually remove `~/.kettu/claude-config`, `~/.kettu/codex-home`, and `~/.kettu/magpie-agy-usage-state.json` (original `~/.claude/*` and `~/.codex/*` files remain untouched).
