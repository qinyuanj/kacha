import sys
from pathlib import Path
from unittest import mock
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import release_gate  # noqa: E402
from release_gate import (  # noqa: E402
    MAX_CHANGELOG_ITEM_LENGTH,
    check_release_notes,
    desktop_version,
    parse_config_version,
    release_notes_section,
)

# 派生说明落盘的固定仓库相对路径（独立于实现常量手写）。
DERIVED_RELATIVE = "build/derived/updater-changelog.md"


def write_repo(root: Path, *, desktop: str | None = "1.5.0", notes: str = "") -> Path:
    """最小仓库：桌面版本清单与更新说明。传 None 表示不写版本。"""
    (root / "docs" / "release").mkdir(parents=True, exist_ok=True)
    config = 'export default {\n  name: "Kacha",\n' + (f'  version: "{desktop}",\n' if desktop else "") + "};\n"
    (root / "mygo.config.ts").write_text(config, encoding="utf-8")
    (root / "docs" / "release" / "changelog.md").write_text(notes, encoding="utf-8")
    return root


VALID_NOTES = "感谢反馈：叶潇彬\n\n# 1.5.0\n\n## 改进\n\n- 版本号接在 1.4.0 后面。\n\n# 1.4.0\n\n## 新增\n\n- 旧版本的一条。\n"


class ReleaseNotesGateTest(unittest.TestCase):
    """更新说明门禁：当前版本要有自己的一节，且该节「新增 / 改进 / 修复」下至少一条。"""

    def assert_rejected(self, notes: str, version: str = "1.5.0") -> str:
        with tempfile.TemporaryDirectory() as tmp:
            root = write_repo(Path(tmp), desktop=version, notes=notes)
            with self.assertRaises(SystemExit) as caught:
                check_release_notes(root, version)
            message = str(caught.exception)
            self.assertIn("更新说明", message)
            self.assertIn(version, message)
            return message

    def test_accepts_the_section_for_the_current_version(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = write_repo(Path(tmp), notes=VALID_NOTES)
            check_release_notes(root, "1.5.0")

    def test_rejects_a_changelog_without_the_current_version(self):
        self.assert_rejected("# 1.4.0\n\n## 修复\n\n- 旧版本的一条。\n")

    def test_heading_must_equal_the_version_exactly(self):
        self.assert_rejected("# v1.5.0\n\n## 新增\n\n- 一条。\n")

    def test_items_outside_known_groups_do_not_count(self):
        self.assert_rejected("# 1.5.0\n\n- 没有分组的一条。\n\n## 其他\n\n- 未知分组的一条。\n")

    def test_section_inside_an_html_comment_does_not_count(self):
        self.assert_rejected("<!--\n# 1.5.0\n\n## 新增\n\n- 还没定稿。\n-->\n\n# 1.4.0\n\n## 修复\n\n- 旧版本的一条。\n")

    def test_rejects_a_section_without_items(self):
        self.assert_rejected("# 1.5.0\n\n## 新增\n\n# 1.4.0\n\n## 修复\n\n- 旧版本的一条。\n")

    def test_items_of_other_versions_do_not_count(self):
        self.assert_rejected("# 1.5.0\n\n# 1.4.0\n\n## 新增\n\n- 旧版本的一条。\n")

    def test_rejects_a_long_item(self):
        self.assert_rejected(
            "# 1.5.0\n\n## 改进\n\n- " + "字" * (MAX_CHANGELOG_ITEM_LENGTH + 1) + "\n"
        )

    def test_rejects_implementation_details(self):
        message = self.assert_rejected(
            "# 1.5.0\n\n## 修复\n\n- 修复 token 过期后无法发送反馈的问题。\n"
        )
        self.assertIn("技术细节", message)

    def test_rejects_too_many_items(self):
        notes = "# 1.5.0\n\n## 改进\n\n" + "\n".join(f"- 第 {index} 条。" for index in range(6)) + "\n"
        message = self.assert_rejected(notes)
        self.assertIn("不能超过 5 条", message)


class ReleaseNotesSourceTest(unittest.TestCase):
    """发布说明只有一个来源：changelog.md 的当前版本一节（ADR 0024）。"""

    def test_section_is_taken_from_the_single_changelog(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = write_repo(Path(tmp), notes=VALID_NOTES)
            section = release_notes_section(root, "1.5.0")
            self.assertTrue(section.startswith("# 1.5.0"), section)
            self.assertIn("- 版本号接在 1.4.0 后面。", section)
            self.assertNotIn("感谢反馈", section, "顶层致谢不能混进单版本发布说明")
            self.assertNotIn("旧版本的一条", section, "历史版本的条目不能混进当前版本的发布说明")
            self.assertFalse((root / "docs" / "release" / "release-notes-1.5.0.md").exists())

    def test_missing_section_is_reported_with_the_changelog_path(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = write_repo(Path(tmp), notes="# 1.4.0\n\n## 修复\n\n- 旧的一条。\n")
            with self.assertRaises(SystemExit) as caught:
                release_notes_section(root, "1.5.0")
            self.assertIn("changelog.md", str(caught.exception))
            self.assertIn("1.5.0", str(caught.exception))

    def test_nothing_is_read_from_a_second_release_notes_file(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = write_repo(Path(tmp), notes=VALID_NOTES)
            (root / "docs" / "release" / "release-notes-1.5.0.md").write_text("# 1.5.0\n\n另一份来源。\n", encoding="utf-8")
            self.assertNotIn("另一份来源", release_notes_section(root, "1.5.0"))


class DesktopVersionGateTest(unittest.TestCase):
    def test_reads_the_only_version_manifest_without_a_server_directory(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = write_repo(Path(tmp), desktop="1.5.0")
            self.assertEqual(desktop_version(root), "1.5.0")
            self.assertFalse((root / "server").exists())

    def test_reports_the_desktop_config_without_a_version(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = write_repo(Path(tmp), desktop=None)
            with self.assertRaises(SystemExit) as caught:
                desktop_version(root)
            self.assertIn("mygo.config.ts", str(caught.exception))


class ReleaseBundleSnapshotGateTest(unittest.TestCase):
    """Python 发布门禁只负责：五件套齐全非空/限长、冻结字节快照、派生说明与调用 Go verifyrelease。

    具体的 JSON 严格形态、SHA256SUMS 与双签名规则唯一 owner 在 Go desktop/cmd/verifyrelease（main_test.go），
    这里不重复半套规则。
    """

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        root = Path(self.temp.name)
        self.release_dir = root / "out"
        self.release_dir.mkdir()
        self.changelog_root = root / "repo"
        changelog = self.changelog_root / "docs" / "release"
        changelog.mkdir(parents=True)
        (changelog / "changelog.md").write_text(
            "# 1.5.0\n\n## 改进\n\n- 一条。\n\n# 1.4.0\n\n## 修复\n\n- 旧。\n",
            encoding="utf-8",
        )
        self.files = {
            "kacha-1.5.0-windows-amd64.tar.gz": b"archive-bytes",
            "kacha-setup-1.5.0-amd64.exe": b"installer-bytes",
            "kacha-setup-1.5.0-amd64.exe.sig": b"sig-bytes\n",
            "SHA256SUMS": b"0" * 64 + b"  placeholder\n",
            "update-windows-amd64.json": b'{"version":"1.5.0"}',
        }
        for name, data in self.files.items():
            (self.release_dir / name).write_bytes(data)

    def test_returns_frozen_snapshot_in_upload_order_and_passes_derived_changelog(self):
        seen: dict[str, object] = {}

        def fake_verify(staged_dir, version, *, repo_root, changelog_path):
            seen["staged_dir"] = Path(staged_dir)
            seen["version"] = version
            seen["changelog_text"] = Path(changelog_path).read_text(encoding="utf-8")

        with mock.patch.object(release_gate, "verify_release_signatures", side_effect=fake_verify):
            snapshot = release_gate.verify_release_bundle(
                self.release_dir,
                "1.5.0",
                repo_root=self.changelog_root,
            )

        self.assertEqual(list(snapshot.keys()), list(self.files.keys()), "快照顺序即上传顺序，描述严格最后")
        self.assertEqual(snapshot, self.files)
        self.assertEqual(seen["version"], "1.5.0")
        derived = str(seen["changelog_text"])
        self.assertIn("## 1.5.0", derived)
        self.assertIn("- 一条。", derived)
        self.assertNotIn("# 1.4.0", derived)

        # 验签完成后修改磁盘文件，不影响已冻结返回的字节快照。
        (self.release_dir / "kacha-1.5.0-windows-amd64.tar.gz").write_bytes(b"evil-after-verify")
        self.assertEqual(snapshot["kacha-1.5.0-windows-amd64.tar.gz"], b"archive-bytes")

    def test_missing_or_empty_asset_fails_before_calling_go(self):
        for name in self.files:
            for mode in ("missing", "empty"):
                with self.subTest(name=name, mode=mode):
                    for n in self.files:
                        (self.release_dir / n).write_bytes(self.files[n])
                    if mode == "missing":
                        (self.release_dir / name).unlink()
                    else:
                        (self.release_dir / name).write_bytes(b"")
                    with (
                        mock.patch.object(release_gate, "verify_release_signatures") as verifier,
                        self.assertRaises(SystemExit) as caught,
                    ):
                        release_gate.verify_release_bundle(
                            self.release_dir, "1.5.0", repo_root=self.changelog_root
                        )
                    self.assertIn(name, str(caught.exception))
                    verifier.assert_not_called()

    def test_oversized_descriptor_is_bounded_before_calling_go(self):
        (self.release_dir / "update-windows-amd64.json").write_bytes(b"x" * ((1 << 20) + 1))
        with (
            mock.patch.object(release_gate, "verify_release_signatures") as verifier,
            self.assertRaises(SystemExit) as caught,
        ):
            release_gate.verify_release_bundle(self.release_dir, "1.5.0", repo_root=self.changelog_root)
        self.assertIn("上限", str(caught.exception))
        verifier.assert_not_called()

    def test_non_formal_version_rejected_before_assembling_asset_paths(self):
        for bad_version in ("1.5.0-rc1", "v1.5.0", "1.5", "../1.5.0"):
            with self.subTest(bad_version=bad_version), mock.patch.object(release_gate, "verify_release_signatures") as verifier:
                with self.assertRaises(SystemExit) as caught:
                    release_gate.verify_release_bundle(
                        self.release_dir,
                        bad_version,
                        repo_root=self.changelog_root,
                    )
            self.assertIn("正式版本号必须", str(caught.exception))
            verifier.assert_not_called()

    def test_go_verification_failure_aborts_gate(self):
        with (
            mock.patch.object(
                release_gate,
                "verify_release_signatures",
                side_effect=SystemExit("发布签名验证失败：验签失败"),
            ),
            self.assertRaises(SystemExit),
        ):
            release_gate.verify_release_bundle(self.release_dir, "1.5.0", repo_root=self.changelog_root)


class ConfigVersionParsingTest(unittest.TestCase):
    def test_block_comment_is_not_the_product_version(self):
        self.assertEqual(parse_config_version('export default {\n/*\nversion: "9.9.9",\n*/\nversion: "1.5.0",\n};'), "1.5.0")

    """桌面配置的版本解析：配置是普通对象，版本只在那一处定义。"""

    def test_reads_the_version(self):
        self.assertEqual(parse_config_version('export default {\n  version: "1.5.0",\n};\n'), "1.5.0")

    def test_accepts_single_quotes(self):
        self.assertEqual(parse_config_version("export default {\n  version: '1.5.0',\n};\n"), "1.5.0")

    def test_missing_version_is_none(self):
        self.assertIsNone(parse_config_version('export default {\n  name: "Kacha",\n};\n'))

    def test_rejects_noncanonical_case_and_case_equivalent_aliases(self):
        # MyGo 用 Go encoding/json 解析配置，字段匹配不区分大小写、后者覆盖前者；
        # 预检若按精确键名读取 version，就会与 Node/Go 实际生效值不一致。
        for text in (
            'export default {\n  Version: "1.5.0",\n};\n',
            'export default {\n  VERSION: "1.5.0",\n};\n',
            'export default {\n  version: "1.5.0",\n  Version: "9.9.9",\n};\n',
            'export default {\n  Version: "9.9.9",\n  version: "1.5.0",\n};\n',
        ):
            with self.subTest(text=text):
                self.assertIsNone(parse_config_version(text))

    def test_updater_config_rejects_case_aliases_of_protected_fields(self):
        base = (
            'export default {\n  version: "1.5.0",\n'
            '  updates: {\n    url: "https://updates.kacha.invalid/updates",\n'
            '    publicKey: "6su3Jn5oKFmNjgKR0ww1yTBvMJCT1W70XyLsyD/KSGk=",\n'
            '    changelog: "build/derived/updater-changelog.md",\n    deltas: 0,\n  },\n};\n'
        )
        for bad in (
            base.replace('version: "1.5.0"', 'Version: "1.5.0"'),
            base.replace('version: "1.5.0"', 'version: "1.5.0", version: "1.5.0", VERSION: "1.5.0"'),
            base.replace("updates: {", "Updates: {"),
            base.replace('url: "https://', 'URL: "https://'),
            base.replace('publicKey:', 'PublicKey:'),
            base.replace('publicKey:', 'publicKey: "different", PUBLICKEY:'),
            base.replace("deltas: 0", "DELTAS: 0"),
            base.replace("deltas: 0", "deltas: 0, Deltas: 0"),
            base.replace('changelog:', 'Changelog:'),
        ):
            with self.subTest(bad=bad), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                (root / "mygo.config.ts").write_text(bad, encoding="utf-8")
                key_file = root / release_gate.PUBLISHER_KEY_FILE
                key_file.parent.mkdir(parents=True)
                key_file.write_text("6su3Jn5oKFmNjgKR0ww1yTBvMJCT1W70XyLsyD/KSGk=\n", encoding="utf-8")
                problems = release_gate.updater_config_problems(root)
                self.assertTrue(problems, f"非规范大小写/大小写别名不应通过预检：{bad}")
                self.assertIsNone(parse_config_version(bad))

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "mygo.config.ts").write_text(base, encoding="utf-8")
            key_file = root / release_gate.PUBLISHER_KEY_FILE
            key_file.parent.mkdir(parents=True)
            key_file.write_text("6su3Jn5oKFmNjgKR0ww1yTBvMJCT1W70XyLsyD/KSGk=\n", encoding="utf-8")
            self.assertEqual(release_gate.updater_config_problems(root), [])
            self.assertEqual(parse_config_version(base), "1.5.0")

    def test_rejects_non_ascii_and_unicode_folded_keys_on_protected_levels_while_keeping_nested_keys(self):
        # Go encoding/json 使用 Unicode simple case folding（如 U+017F 'ſ' 折叠到 's'、U+212A 'K' 折叠到 'k'），
        # 顶层与 updates 段必须限制为规范 ASCII 属性名；更深嵌套对象里的业务/本地化键保持合法。
        base = (
            'export default {\n  version: "1.5.0",\n'
            '  updates: {\n    url: "https://updates.kacha.invalid/updates",\n'
            '    publicKey: "6su3Jn5oKFmNjgKR0ww1yTBvMJCT1W70XyLsyD/KSGk=",\n'
            '    changelog: "build/derived/updater-changelog.md",\n    deltas: 0,\n  },\n};\n'
        )
        unicode_bad_configs = (
            base.replace('version: "1.5.0"', 'version: "1.5.0", "ver\u017fion": "9.9.9"'),
            base.replace('version: "1.5.0"', '"ver\u017fion": "1.5.0"'),
            base.replace("updates: {", '"update\u017f": {'),
            base.replace('version: "1.5.0"', 'version: "1.5.0", "版本": "9.9.9"'),
            base.replace('version: "1.5.0"', 'version: "1.5.0", " version": "9.9.9"'),
            base.replace('publicKey:', 'publicKey: "6su3Jn5oKFmNjgKR0ww1yTBvMJCT1W70XyLsyD/KSGk=", "public\u212aey":'),
            base.replace("deltas: 0", 'deltas: 0, "delta\u017f": 1'),
            base.replace("deltas: 0", 'deltas: 0, "增量": 1'),
            base.replace('url: "https://', 'url: "https://updates.kacha.invalid/updates", "url\u200b": "https://'),
        )
        for bad in unicode_bad_configs:
            with self.subTest(bad=bad), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                (root / "mygo.config.ts").write_text(bad, encoding="utf-8")
                key_file = root / release_gate.PUBLISHER_KEY_FILE
                key_file.parent.mkdir(parents=True)
                key_file.write_text("6su3Jn5oKFmNjgKR0ww1yTBvMJCT1W70XyLsyD/KSGk=\n", encoding="utf-8")
                self.assertTrue(release_gate.updater_config_problems(root), f"两层受保护对象的非规范 ASCII/Unicode 键不应通过：{bad}")
                self.assertIsNone(parse_config_version(bad))

        nested_ok = (
            'export default {\n'
            '  name: "卡嚓",\n'
            '  version: "1.5.0",\n'
            '  windows: { installerInclude: "installer/installer.nsh" },\n'
            '  i18n: { "zh-CN": { "启动提示": "欢迎使用" } },\n'
            '  updates: {\n'
            '    url: "https://updates.kacha.invalid/updates",\n'
            '    publicKey: "6su3Jn5oKFmNjgKR0ww1yTBvMJCT1W70XyLsyD/KSGk=",\n'
            '    changelog: "build/derived/updater-changelog.md",\n'
            '    deltas: 0,\n'
            '  },\n'
            '};\n'
        )
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "mygo.config.ts").write_text(nested_ok, encoding="utf-8")
            key_file = root / release_gate.PUBLISHER_KEY_FILE
            key_file.parent.mkdir(parents=True)
            key_file.write_text("6su3Jn5oKFmNjgKR0ww1yTBvMJCT1W70XyLsyD/KSGk=\n", encoding="utf-8")
            self.assertEqual(release_gate.updater_config_problems(root), [])
            self.assertEqual(parse_config_version(nested_ok), "1.5.0")


class UpdaterChangelogDerivationTest(unittest.TestCase):
    """#316 AC2：派生说明从唯一 changelog.md 当前版本节派生，去注释、标题降一级、格式逐字固定。"""

    def test_derives_version_and_groups_one_level_down_without_comments_or_history(self):
        raw = (
            "<!--\n# 9.9.9\n## 新增\n- 注释里的版本绝不能进来\n-->\n"
            "感谢反馈：张三\n\n"
            "# 1.5.0\n\n## 新增\n\n- 新功能甲。\n<!-- 行内说明 # 忽略 -->\n\n## 改进\n\n- 改进乙。\n\n## 修复\n\n- 修复丙。\n\n"
            "# 1.4.0\n\n## 新增\n\n- 旧版本条目。\n"
        )
        expected = (
            "## 1.5.0\n\n"
            "### 新增\n\n"
            "- 新功能甲。\n\n"
            "### 改进\n\n"
            "- 改进乙。\n\n"
            "### 修复\n\n"
            "- 修复丙。\n"
        )
        self.assertEqual(release_gate.derive_updater_changelog(raw, "1.5.0"), expected)

    def test_missing_version_section_raises_system_exit(self):
        with self.assertRaises(SystemExit):
            release_gate.derive_updater_changelog("# 1.4.0\n\n## 新增\n\n- 旧。\n", "1.5.0")
        # 注释里的当前版本标题不算真实源节。
        with self.assertRaises(SystemExit):
            release_gate.derive_updater_changelog("<!--\n# 1.5.0\n\n## 新增\n\n- 未定稿。\n-->\n", "1.5.0")

    def test_verify_derived_changelog_catches_on_disk_drift_and_crlf(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            target = root / DERIVED_RELATIVE
            target.parent.mkdir(parents=True)
            expected = "## 1.5.0\n\n### 新增\n\n- 一条。\n"
            target.write_bytes(expected.encode("utf-8"))
            # 与给定派生期望一致时通过。
            release_gate.verify_derived_changelog(root, expected)
            # 篡改磁盘内容（哪怕只是换行变成 CRLF）必须被字节级核对拒绝。
            target.write_bytes(expected.replace("\n", "\r\n").encode("utf-8"))
            with self.assertRaises(SystemExit):
                release_gate.verify_derived_changelog(root, expected)
            target.unlink()
            with self.assertRaises(SystemExit):
                release_gate.verify_derived_changelog(root, expected)


if __name__ == "__main__":
    unittest.main()
