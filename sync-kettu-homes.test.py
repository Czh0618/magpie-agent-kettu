import json
import os
import runpy
import shutil
import sys
import tempfile
import unittest
from unittest.mock import patch
from pathlib import Path

try:
    import tomllib
except ModuleNotFoundError:
    import tomli as tomllib


MODULE = runpy.run_path(Path(__file__).with_name("sync-kettu-homes.py"))


class SyncKettuHomesTests(unittest.TestCase):
    def test_empty_target_env_inherits_only_recognized_local_gateway(self):
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            source = home / ".claude/settings.json"
            target = home / ".kettu/claude-config/settings.json"
            source.parent.mkdir()
            target.parent.mkdir(parents=True)
            url = "ANTHROPIC_BASE_URL"
            auth = "ANTHROPIC_AUTH_TOKEN"
            source_env = {url: "http://127.0.0.1:4567/agent/claude", auth: "fixture"}
            source.write_text(json.dumps({"env": source_env}))
            target.write_text(json.dumps({"env": {"FLAG": "keep"}}))
            MODULE["sync_claude"](home, False)
            env = json.loads(target.read_text())["env"]
            self.assertEqual(env[url], "http://127.0.0.1:4567/agent/kettu")
            self.assertEqual(env[auth], "fixture")
            self.assertEqual(env["FLAG"], "keep")
            explicit = "http://127.0.0.1:3425"
            merge = MODULE["merge_claude_env"]
            self.assertEqual(merge(source_env, {}, explicit), {url: explicit + "/agent/kettu"})
            self.assertEqual(merge(source_env, env, explicit), env)
            for other in ("http://127.0.0.1:11434", "http://localhost:4567/agent/other",
                          "https://example.org/agent/claude"):
                self.assertEqual(merge({url: other, auth: "fixture"}, {}, None),
                                 {url: explicit + "/agent/kettu"})

    def test_adopts_legacy_hardlink_and_matching_windows_copy_without_touching_edits(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            dst = root / "dst"
            dst.mkdir()
            names = ["linked", "copied", "edited", "independent"]
            for name in names:
                (root / name).write_text("original")
            os.link(root / "linked", dst / "linked")
            shutil.copy2(root / "copied", dst / "copied")
            (dst / "edited").write_text("personal")
            (dst / "independent").write_text("original")
            os.utime(dst / "independent", (1000, 1000))
            sync = MODULE["sync_symlinks"]
            with patch.object(sys, "platform", "win32"):
                self.assertEqual(sync(root, dst, names, True)["conflict"], 2)
                self.assertFalse((dst / ".kettu-sync-state.json").exists())
                self.assertEqual(sync(root, dst, names, False)["ok"], 2)
            state = MODULE["load_sync_state"](dst)
            self.assertEqual(set(state), {"linked", "copied"})
            self.assertEqual(state["linked"]["kind"], "hardlink")
            self.assertEqual(state["copied"]["kind"], "copied")
            (root / "copied").write_text("new")
            sync(root, dst, names, False)
            self.assertEqual((dst / "copied").read_text(), "new")
            self.assertEqual((dst / "edited").read_text(), "personal")

    def test_codex_rewrite_only_changes_configured_gateway(self):
        content = '''openai_base_url = "http://127.0.0.1:3425/backend-api/codex"
experimental_realtime_ws_base_url = "http://127.0.0.1:3425/v1/realtime"
[model_providers.magpie]
base_url = "http://127.0.0.1:3425/v1"
[model_providers.other]
base_url = "http://localhost:11434/v1"
external = "https://example.org/v1"
'''

        rewritten, count = MODULE["rewrite_codex_urls"](content)

        self.assertEqual(count, 2)
        self.assertIn('openai_base_url = "http://127.0.0.1:3425/agent/kettu/backend-api/codex"', rewritten)
        self.assertIn('base_url = "http://127.0.0.1:3425/agent/kettu/v1"', rewritten)
        self.assertIn('experimental_realtime_ws_base_url = "http://127.0.0.1:3425/v1/realtime"', rewritten)
        self.assertIn('base_url = "http://localhost:11434/v1"', rewritten)
        self.assertIn('external = "https://example.org/v1"', rewritten)

    def test_codex_resync_preserves_existing_custom_config_and_validates_toml(self):
        with tempfile.TemporaryDirectory() as raw_tmp:
            home = Path(raw_tmp)
            source = home / ".codex/config.toml"
            destination = home / ".kettu/codex-home/config.toml"
            source.parent.mkdir(parents=True)
            destination.parent.mkdir(parents=True)
            source.write_text(
                '[model_providers.magpie]\nbase_url = "http://127.0.0.1:3425/v1"\n'
                '[hooks.state."/source/hooks.json:one"]\nenabled = true\n'
            )
            destination.write_text(
                '[model_providers.magpie]\nbase_url = "http://127.0.0.1:3425/agent/kettu/v1"\n'
                '[projects."/tmp/custom"]\ntrust_level = "trusted"\n'
            )

            MODULE["sync_codex"](home, False)

            parsed = tomllib.loads(destination.read_text())
            self.assertEqual(parsed["projects"]["/tmp/custom"]["trust_level"], "trusted")
            self.assertIn("/kettu", parsed["model_providers"]["magpie"]["base_url"])
            self.assertIn("hooks.state", destination.read_text())

    def test_codex_resync_does_not_duplicate_parent_table(self):
        source = '[model_providers.magpie]\nbase_url = "http://127.0.0.1:3425/v1"\n'
        destination = '[model_providers]\nselected = "magpie"\n'

        merged = MODULE["merge_toml_documents"](source, destination)

        parsed = tomllib.loads(merged)
        self.assertEqual(parsed["model_providers"]["magpie"]["base_url"], "http://127.0.0.1:3425/v1")
        self.assertEqual(parsed["model_providers"]["selected"], "magpie")

    def test_resync_merges_nested_tables_and_multiline_values(self):
        source = 'model = "src"\n[features]\nhooks = true\nnew_feature = true\n'
        target = 'model = "dst"\nargs = [\n "a",\n "b",\n]\n[features]\nhooks = false\ncustom = true\n'
        merge = MODULE["merge_toml_documents"]
        result = merge(source, target)
        self.assertEqual(tomllib.loads(result), {
            "model": "dst", "args": ["a", "b"],
            "features": {"hooks": False, "custom": True, "new_feature": True},
        })
        self.assertEqual(merge(source, result), result)

    def test_no_parser_fails_before_writing(self):
        merge = MODULE["merge_toml_documents"]
        with patch.dict(merge.__globals__, {"tomllib": None}):
            with self.assertRaisesRegex(RuntimeError, "tomli"):
                merge('model = "src"', 'model = "dst"')

    def test_replace_agent_prefix_once_and_only_for_magpie(self):
        source = """openai_base_url = 'http://127.0.0.1:3425/agent/codex/backend-api/codex'
[model_providers.magpie]
base_url = "http://127.0.0.1:3425/agent/codex/v1"
[model_providers.other]
base_url = "http://127.0.0.1:3425/v1"
"""
        rewritten, count = MODULE["rewrite_codex_urls"](source)
        self.assertEqual(rewritten, source.replace("/agent/codex/", "/agent/kettu/"))
        self.assertEqual(count, 2)
        self.assertEqual(MODULE["rewrite_codex_urls"](rewritten), (rewritten, 0))

    def test_claude_preserves_permissions_and_isolates_gateway_credentials(self):
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            src = home / ".claude/settings.json"
            dst = home / ".kettu/claude-config/settings.json"
            src.parent.mkdir()
            dst.parent.mkdir(parents=True)
            src.write_text(json.dumps({
                "permissions": {"allow": ["source"], "deny": ["common"]},
                "env": {"ANTHROPIC_BASE_URL": "http://127.0.0.1:11434",
                        "ANTHROPIC_AUTH_TOKEN": "fixture", "FLAG": "source"},
            }))
            dst.write_text(json.dumps({
                "permissions": {"allow": ["target"]},
                "env": {"ANTHROPIC_BASE_URL": "http://127.0.0.1:3425/agent/kettu", "FLAG": "target"},
            }))
            MODULE["sync_claude"](home, False)
            config = json.loads(dst.read_text())
            self.assertNotIn("ANTHROPIC_AUTH_TOKEN", config["env"])
            self.assertEqual(config["env"]["FLAG"], "target")
            self.assertEqual(config["permissions"], {"allow": ["target"], "deny": ["common"]})

    def test_dry_run_preserves_tracked_files_and_state(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            dst = root / "dst"
            dst.mkdir()
            for name in ["copy", "link"]:
                (root / name).write_text("new")
                (dst / name).write_text("old")
            MODULE["save_sync_state"](dst, {
                "copy": {"kind": "copied", "digest": MODULE["file_digest"](dst / "copy")},
                "link": {"kind": "hardlink"},
            })
            def snapshot():
                return {p.name: (p.lstat().st_ino, p.read_bytes()) for p in dst.iterdir()}
            before = snapshot()
            MODULE["sync_symlinks"](root, dst, ["copy", "link"], True)
            self.assertEqual(snapshot(), before)

    def test_claude_resync_preserves_target_settings_and_rejects_external_source_gateway(self):
        with tempfile.TemporaryDirectory() as raw_tmp:
            home = Path(raw_tmp)
            source = home / ".claude/settings.json"
            destination = home / ".kettu/claude-config/settings.json"
            source.parent.mkdir(parents=True)
            destination.parent.mkdir(parents=True)
            source.write_text(json.dumps({"env": {"ANTHROPIC_BASE_URL": "https://example.org"}, "model": "opus"}))
            destination.write_text(json.dumps({
                "env": {
                    "ANTHROPIC_BASE_URL": "http://127.0.0.1:3425/agent/kettu",
                    "ANTHROPIC_AUTH_TOKEN": "target-token",
                },
                "customSetting": True,
            }))

            MODULE["sync_claude"](home, False)

            result = json.loads(destination.read_text())
            self.assertEqual(result["env"]["ANTHROPIC_BASE_URL"], "http://127.0.0.1:3425/agent/kettu")
            self.assertEqual(result["env"]["ANTHROPIC_AUTH_TOKEN"], "target-token")
            self.assertTrue(result["customSetting"])
            self.assertNotIn("model", result)

    def test_claude_does_not_copy_external_source_token_into_kettu(self):
        with tempfile.TemporaryDirectory() as raw_tmp:
            home = Path(raw_tmp)
            source = home / ".claude/settings.json"
            destination = home / ".kettu/claude-config/settings.json"
            source.parent.mkdir(parents=True)
            destination.parent.mkdir(parents=True)
            source.write_text(json.dumps({
                "env": {
                    "ANTHROPIC_BASE_URL": "https://example.org",
                    "ANTHROPIC_AUTH_TOKEN": "source-token",
                },
            }))
            destination.write_text(json.dumps({
                "env": {"ANTHROPIC_BASE_URL": "http://127.0.0.1:3425/agent/kettu"},
            }))

            MODULE["sync_claude"](home, False)

            result = json.loads(destination.read_text())
            self.assertNotIn("ANTHROPIC_AUTH_TOKEN", result["env"])

    def test_windows_hook_paths_match_across_case_and_separators_preserving_suffix(self):
        paths = {
            "src_hooks_path": r"C:\Users\Me\.codex\hooks.json",
            "dst_hooks_path": r"C:\Users\Me\.kettu\codex-home\hooks.json",
        }
        content = """[hooks.state.'c:/users/me/.codex/hooks.json:Run:ABC']
enabled = true
[hooks.state.'C:/USERS/me/.codex/hooks.json:Existing']
enabled = true
[hooks.state.'c:/users/me/.kettu/codex-home/hooks.json:Existing']
enabled = false
"""
        append = MODULE["append_codex_hooks_state"]
        updated, count = append(content, **paths)
        self.assertEqual(count, 1)
        states = tomllib.loads(updated)["hooks"]["state"]
        self.assertTrue(states[paths["dst_hooks_path"] + ":Run:ABC"]["enabled"])
        self.assertFalse(states["c:/users/me/.kettu/codex-home/hooks.json:Existing"]["enabled"])
        self.assertEqual(append(updated, **paths), (updated, 0))

    def test_hook_table_with_trailing_comment_is_copied_without_duplicate_tables(self):
        content = '[hooks.state."/source/hooks.json:one"]\nenabled = true\n[features] # flags\nhooks = true\n'

        updated, count = MODULE["append_codex_hooks_state"](
            content,
            src_hooks_path="/source/hooks.json",
            dst_hooks_path="/target/hooks.json",
        )

        self.assertEqual(count, 1)
        tomllib.loads(updated)
        self.assertEqual(updated.count("[features]"), 1)

    def test_replaced_hardlink_is_only_refreshed_on_real_run(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            dst = root / "dst"
            dst.mkdir()
            source = root / "hooks.json"
            target = dst / "hooks.json"
            source.write_text("first")
            sync = MODULE["sync_symlinks"]

            def hardlink(src, dest):
                os.link(src, dest)
                return "hardlink"

            with patch.dict(sync.__globals__, {"create_link": hardlink}):
                sync(root, dst, [source.name], False)
                new = root / "new"
                new.write_text("second")
                new.replace(source)
                sync(root, dst, [source.name], True)
                self.assertEqual(target.read_text(), "first")
                sync(root, dst, [source.name], False)
                self.assertTrue(target.samefile(source))
                new.write_text("personal")
                new.replace(target)
                self.assertEqual(sync(root, dst, [source.name], False)["conflict"], 1)
                self.assertEqual(target.read_text(), "personal")

    def test_windows_copy_fallback_refreshes_unmodified_copy_and_preserves_user_edit(self):
        with tempfile.TemporaryDirectory() as raw_tmp:
            root = Path(raw_tmp)
            source_root = root / "source"
            destination_root = root / "destination"
            source_root.mkdir()
            destination_root.mkdir()
            source = source_root / "hooks.json"
            destination = destination_root / "hooks.json"
            source.write_text("one")

            def copied(src, dst):
                dst.write_bytes(src.read_bytes())
                return "copied"

            with patch.dict(MODULE["sync_symlinks"].__globals__, {"create_link": copied}):
                MODULE["sync_symlinks"](source_root, destination_root, ["hooks.json"], False)
                source.write_text("two")
                MODULE["sync_symlinks"](source_root, destination_root, ["hooks.json"], True)
                self.assertEqual(destination.read_text(), "one")
                sync = MODULE["sync_symlinks"]
                with patch.dict(sync.__globals__, {"save_sync_state": unittest.mock.Mock(side_effect=OSError)}):
                    with self.assertRaises(OSError):
                        sync(source_root, destination_root, ["hooks.json"], False)
                self.assertEqual(destination.read_text(), "two")
                self.assertEqual(sync(source_root, destination_root, ["hooks.json"], False)["ok"], 1)
                source.write_text("three")
                sync(source_root, destination_root, ["hooks.json"], False)
                self.assertEqual(destination.read_text(), "three")
                destination.write_text("user edit")
                result = MODULE["sync_symlinks"](source_root, destination_root, ["hooks.json"], False)

            self.assertEqual(result["conflict"], 1)
            self.assertEqual(destination.read_text(), "user edit")


if __name__ == "__main__":
    unittest.main()
