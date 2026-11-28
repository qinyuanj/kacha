"""质量门禁的判定：改动集只取业务源码，dryer 配对只在碰到改动文件时算违规，范围只有 uml-quality.json 一处；

工具从 dsh-uml-viewer 的单一二进制按子命令调用，mutator 额外复制仓库里被基线测试读到的包外依赖，未覆盖变异点从包内
`.metrics/mutate/*.edn` 快照统计（见 docs/adr/0022）。
"""

from contextlib import redirect_stderr, redirect_stdout
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import quality  # noqa: E402
from quality import (VIEWER_BINARY_NAME, ViewerMissing, Package, Scope, changed_files,  # noqa: E402
                     copy_supported, crap_command, crap_unmeasured, dry_offenders, in_scope, mutation_command,
                     mutation_uncovered, packages, tool_command, uncovered_sites, viewer_binary)

BINARY = Path("/opt/uml-viewer")

REPORT = """DUPLICATE score=0.91
  client/src/a.ts:3-13
  client/src/b.ts:3-14
DUPLICATE score=0.85
  client/src/x.ts:10-30
  client/src/y.ts:40-61
"""


def git_env() -> dict[str, str]:
    """临时仓库用的干净环境。

    pre-push 会设 GIT_DIR / GIT_INDEX_FILE / GIT_WORK_TREE 等变量；不剥掉的话，
    这里的 git add / commit 会写进被推送的那个真实仓库，而不是测试的临时目录。
    """
    return {key: value for key, value in os.environ.items() if not key.startswith("GIT_")}


def git(root: Path, *args: str) -> None:
    subprocess.run(["git", *args], cwd=root, check=True, capture_output=True, env=git_env())


class ScopeTest(unittest.TestCase):
    def test_scope_comes_from_uml_quality_json(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "uml-quality.json").write_text(json.dumps({"standardTools": {
                "sourceRoots": ["client/src"], "exclude": ["**/*.test.ts"]}}), encoding="utf-8")
            self.assertEqual(Scope.load(root), Scope(roots=("client/src",), excludes=("**/*.test.ts",)))

    def test_only_typescript_sources_under_a_root_are_in_scope(self):
        scope = Scope(roots=("client/src",), excludes=())
        self.assertEqual(in_scope(scope, ["client/src/a.ts", "client/src/b.tsx", "desktop/main.go",
                                          "client/e2e/c.ts", "client/src/style.css", "docs/a.md"]),
                         ["client/src/a.ts", "client/src/b.tsx"])

    def test_real_uml_quality_json_excludes_test_helpers_and_generated_bindings(self):
        scope = Scope.load(quality.ROOT)
        self.assertIn("client/src/shell/testing", scope.excludes)
        self.assertIn("client/src/mygo.ts", scope.excludes)
        self.assertEqual(
            in_scope(scope, [
                "client/src/a.ts",
                "client/src/a.test.ts",
                "client/src/ui/b.test.tsx",
                "client/src/core/__fixtures__/sample.ts",
                "client/src/core/testing/packFixture.ts",
                "client/src/shell/testing/fakePort.ts",
                "client/src/mygo.ts",
                "client/src/core/testingHelper.ts",
                "client/src/mygoHelper.ts",
            ]),
            ["client/src/a.ts", "client/src/core/testingHelper.ts", "client/src/mygoHelper.ts"],
        )

    def test_test_only_changes_yield_empty_in_scope(self):
        scope = Scope.load(quality.ROOT)
        self.assertEqual(
            in_scope(scope, [
                "client/src/root.test.ts",
                "client/src/ui/shellPort.test.ts",
                "client/src/ui/Canvas.test.tsx",
                "client/src/core/testing/packFixture.ts",
                "client/src/shell/testing/portContracts.test.ts",
                "client/src/mygo.ts",
            ]),
            [],
        )
        wildcard_scope = Scope(roots=("client/src",), excludes=("**/*.test.ts", "**/*.test.tsx"))
        self.assertEqual(in_scope(wildcard_scope, ["client/src/a.test.ts", "client/src/ui/b.test.tsx"]), [])


class PackagesTest(unittest.TestCase):
    scope = Scope(roots=("client/src",), excludes=("client/src/**/*.test.ts", "client/src/core/testing"))

    def test_frontend_scope_is_relative_to_its_package(self):
        (client,) = packages(self.scope)
        self.assertEqual(client.tool_args(), ["--root", "client", "-s", "src", "--exclude", "src/**/*.test.ts",
                                              "--exclude", "src/core/testing"])
        self.assertEqual(client.own(["client/src/a.ts", "desktop/main.go", "client/src/ui/b.tsx"]),
                         ["src/a.ts", "src/ui/b.tsx"])


class ToolCommandTest(unittest.TestCase):
    def test_crapper_and_dryer_keep_their_scope_arguments_as_subcommands(self):
        client = Package(root="client", source="src", excludes=())
        self.assertEqual(tool_command(BINARY, "crap", [*client.tool_args(), "--threshold", "10", "src/a.ts"]),
                         [str(BINARY), "crap", "--root", "client", "-s", "src", "--threshold", "10", "src/a.ts"])
        self.assertEqual(tool_command(BINARY, "dry", [*client.tool_args(), "--threshold", "0.8"]),
                         [str(BINARY), "dry", "--root", "client", "-s", "src", "--threshold", "0.8"])

    def test_crap_command_appends_use_existing_coverage_only_when_requested(self):
        client = Package(root="client", source="src", excludes=())
        self.assertEqual(crap_command(BINARY, client, ["src/a.ts"]),
                         [str(BINARY), "crap", "--root", "client", "-s", "src", "--threshold", "10", "src/a.ts"])
        self.assertEqual(crap_command(BINARY, client, ["src/a.ts"], use_existing_coverage=True),
                         [str(BINARY), "crap", "--root", "client", "-s", "src", "--threshold", "10",
                          "--use-existing-coverage", "src/a.ts"])


class MutationCommandTest(unittest.TestCase):
    def test_only_the_mutator_gets_the_copy_flag(self):
        client = Package(root="client", source="src", excludes=())
        # mutator 必须带齐被基线测试读到的包外依赖：契约、发版说明与唯一的版本清单（ADR 0022）。
        self.assertEqual(mutation_command(BINARY, client, ["src/a.ts"]),
                         [str(BINARY), "mutate", "--root", "client", "-s", "src", "--copy", "../contracts",
                          "--copy", "../docs/release", "--copy", "../mygo.config.ts", "src/a.ts"])
        # 只有 mutator 带 --copy；crap / dry 不能带这个开关（uml-viewer 1.0.0 也没有）。
        self.assertNotIn("--copy", tool_command(BINARY, "crap", []))
        self.assertNotIn("--copy", tool_command(BINARY, "dry", []))


class CopySupportTest(unittest.TestCase):
    """带 --mutate 时先确认二进制认得 --copy：uml-viewer 1.0.0 还没有这个开关，不能静默跳过。"""

    def test_copy_support_is_read_from_the_help_text(self):
        self.assertTrue(copy_supported("  --copy <path>   Copy this directory into the work copy. May be repeated."))
        self.assertFalse(copy_supported("Usage: mutator [options]\n  --scan  --mutate-all  --since-last-run\n"))


CRAP = """Function                       Namespace                             CC    Cov%     CRAP
----------------------------------------------------------------------------------------
trialGate                      core.ids                               4   N/A       N/A
newId                          core.ids                               1  100.0%     1.0
"""


class CrapUnmeasuredTest(unittest.TestCase):
    def test_functions_without_a_crap_score_are_reported(self):
        self.assertEqual(crap_unmeasured(CRAP), ["core.ids/trialGate"])

    def test_a_fully_measured_report_has_none(self):
        self.assertEqual(crap_unmeasured(CRAP.replace("N/A       N/A", "0.0%     20.0")), [])


class DryOffendersTest(unittest.TestCase):
    def test_a_pair_touching_a_changed_file_is_an_offence(self):
        self.assertEqual(dry_offenders(REPORT, {"client/src/y.ts"}), ["0.85 client/src/x.ts:10-30 <-> client/src/y.ts:40-61"])

    def test_pairs_between_untouched_files_are_existing_debt_not_offences(self):
        self.assertEqual(dry_offenders(REPORT, {"client/src/other.ts"}), [])


# 单行 EDN，格式同 client/.metrics/mutate/*.edn；hash 里塞一个右花括号，证明切分不会把字符串当结构。
SNAPSHOT = ("""{:version 1 :isolation :copy :source "src/ui/nodes.tsx" :namespace "ui.nodes" :outcomes {} :forms ["""
            """{:id "defn/Shell" :kind "defn" :file "src/ui/nodes.tsx" :line 1 :end-line 2 :hash "5c9a}a08" """
            """:killed 0 :survived 0 :uncovered 0 :sites 0} """
            """{:id "defn/Thumb" :kind "defn" :file "src/ui/nodes.tsx" :line 3 :end-line 4 :hash "ab8c" """
            """:killed 0 :survived 0 :uncovered 4 :sites 4} """
            """{:id "defn/Other" :kind "defn" :file "src/ui/other.tsx" :line 5 :end-line 6 :hash "def9" """
            """:killed 0 :survived 0 :uncovered 9 :sites 9}]}""")

SNAPSHOT_CORE = """{:version 1 :source "src/core/a.ts" :namespace "core.a" :forms [{:id "defn/a" :kind "defn" :file "src/core/a.ts" :line 1 :end-line 2 :hash "aa" :killed 1 :survived 0 :uncovered 3 :sites 4}]}"""


class MutationUncoveredTest(unittest.TestCase):
    """未覆盖变异点只统计本次改动的文件：快照目录里还有别的文件上次运行的记录（见 docs/adr/0022）。"""

    def test_only_forms_of_changed_files_count(self):
        self.assertEqual(mutation_uncovered(SNAPSHOT, {"src/ui/nodes.tsx"}), 4)
        self.assertEqual(mutation_uncovered(SNAPSHOT, {"src/ui/other.tsx"}), 9)
        self.assertEqual(mutation_uncovered(SNAPSHOT, {"src/ui/nodes.tsx", "src/ui/other.tsx"}), 13)

    def test_untouched_files_in_the_snapshot_are_existing_debt(self):
        self.assertEqual(mutation_uncovered(SNAPSHOT, {"src/elsewhere.ts"}), 0)

    def test_a_fully_covered_snapshot_has_no_gaps(self):
        self.assertEqual(mutation_uncovered(SNAPSHOT.replace(":uncovered 4", ":uncovered 0"), {"src/ui/nodes.tsx"}), 0)

    def test_an_empty_or_missing_forms_section_has_no_gaps(self):
        self.assertEqual(mutation_uncovered("{:version 1 :forms []}", {"src/ui/nodes.tsx"}), 0)
        self.assertEqual(mutation_uncovered("{:version 1 :source \"src/a.ts\"}", {"src/a.ts"}), 0)


class UncoveredSitesTest(unittest.TestCase):
    def test_snapshots_of_the_package_are_read_and_only_changed_files_counted(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            directory = root / "client" / ".metrics" / "mutate"
            directory.mkdir(parents=True)
            (directory / "ui.nodes.edn").write_text(SNAPSHOT, encoding="utf-8")
            (directory / "core.a.edn").write_text(SNAPSHOT_CORE, encoding="utf-8")
            package = Package(root="client", source="src", excludes=())
            self.assertEqual(uncovered_sites(root, package, ["src/ui/nodes.tsx"]), 4)
            self.assertEqual(uncovered_sites(root, package, ["src/ui/nodes.tsx", "src/core/a.ts"]), 7)

    def test_a_package_without_snapshots_has_no_gaps(self):
        with tempfile.TemporaryDirectory() as tmp:
            self.assertEqual(uncovered_sites(Path(tmp), Package(root="client", source="src", excludes=()), ["src/x.ts"]), 0)


class ViewerBinaryTest(unittest.TestCase):
    """二进制发现：UML_VIEWER_BIN 优先，其次 DSH 插件里 current.json 记的版本（见 docs/adr/0022）。"""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.dsh_home = self.root / "dsh"

    def install_plugin(self, version: str = "1.0.0") -> Path:
        plugin = self.dsh_home / "dsh-uml-viewer"
        binary = plugin / version / VIEWER_BINARY_NAME
        binary.parent.mkdir(parents=True)
        binary.write_bytes(b"")
        (plugin / "current.json").write_text(json.dumps({"version": version, "size": 1, "sha256": "0" * 64}),
                                             encoding="utf-8")
        return binary

    def test_the_plugin_install_under_dsh_home_is_the_default(self):
        installed = self.install_plugin("2.3.4")
        self.assertEqual(viewer_binary({"DSH_HOME": str(self.dsh_home)}), installed)

    def test_the_environment_variable_wins_over_the_plugin_install(self):
        self.install_plugin()
        configured = self.root / "custom" / VIEWER_BINARY_NAME
        configured.parent.mkdir()
        configured.write_bytes(b"")
        self.assertEqual(viewer_binary({"UML_VIEWER_BIN": str(configured), "DSH_HOME": str(self.dsh_home)}), configured)

    def test_a_version_record_without_the_binary_is_missing(self):
        plugin = self.dsh_home / "dsh-uml-viewer"
        plugin.mkdir(parents=True)
        (plugin / "current.json").write_text(json.dumps({"version": "9.9.9"}), encoding="utf-8")
        with self.assertRaises(ViewerMissing):
            viewer_binary({"DSH_HOME": str(self.dsh_home)})

    def test_a_missing_binary_says_how_to_install_it_or_point_at_it(self):
        with self.assertRaises(ViewerMissing) as caught:
            viewer_binary({"DSH_HOME": str(self.dsh_home)})
        self.assertIn("UML_VIEWER_BIN", str(caught.exception))
        self.assertIn("dsh-uml-viewer", str(caught.exception))

    def test_a_configured_path_that_is_not_a_file_is_an_error(self):
        missing = self.root / "nope"
        with self.assertRaises(ViewerMissing) as caught:
            viewer_binary({"UML_VIEWER_BIN": str(missing)})
        self.assertIn(str(missing), str(caught.exception))


class QualityBaseTest(unittest.TestCase):
    """用户可见输出断言使用独立字面量，避免从被测实现复用文案而形成同义反复。"""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        git(self.root, "init", "-q", "-b", "main")
        git(self.root, "config", "user.email", "t@example.com")
        git(self.root, "config", "user.name", "t")
        (self.root / "uml-quality.json").write_text(json.dumps({"standardTools": {
            "sourceRoots": ["client/src"]}}), encoding="utf-8")
        self.commit_all("base")
        self.update_ref("main")
        self.update_ref("pr-base")
        patch = mock.patch.object(quality, "ROOT", self.root)
        patch.start()
        self.addCleanup(patch.stop)

    def commit_all(self, message: str) -> None:
        git(self.root, "add", ".")
        git(self.root, "commit", "-q", "-m", message)

    def update_ref(self, name: str) -> None:
        git(self.root, "update-ref", f"refs/remotes/origin/{name}", "HEAD")

    def test_origin_main_remains_the_default_base(self):
        output = io.StringIO()
        with redirect_stdout(output):
            result = quality.main([])
        self.assertEqual(result, 0)
        self.assertIn("自 origin/main", output.getvalue())

    def test_go_coverage_notice_is_printed(self):
        """Go 未接入 CRAP / DRY 必须在输出里明说，不让人误以为跑过了（独立断言，别混进基线用例）。"""
        output = io.StringIO()
        with redirect_stdout(output):
            self.assertEqual(quality.main([]), 0)
        printed = output.getvalue()
        self.assertIn("Go 当前只由 go test ./... 验证", printed)
        self.assertIn("未接入这两项质量指标", printed)

    def test_mutation_is_announced_as_disabled_with_its_reason(self):
        """#193：不跑变异测试必须明说，静默跳过会让人以为跑过了。"""
        output = io.StringIO()
        with redirect_stdout(output):
            self.assertEqual(quality.main([]), 0)
        printed = output.getvalue()
        self.assertIn("变异测试未启用", printed)
        self.assertIn("docs/adr/0020", printed)
        self.assertIn("CRAP 与重复检查", printed)

    def test_an_explicit_pr_base_is_used_for_the_comparison(self):
        output = io.StringIO()
        with redirect_stdout(output):
            result = quality.main(["--base", "origin/pr-base"])
        self.assertEqual(result, 0)
        self.assertIn("自 origin/pr-base", output.getvalue())

    def test_a_missing_base_fails_clearly_instead_of_skipping_the_gate(self):
        errors = io.StringIO()
        with redirect_stdout(io.StringIO()), redirect_stderr(errors):
            result = quality.main(["--base", "origin/missing"])
        self.assertEqual(result, 1)
        self.assertIn("origin/missing", errors.getvalue())
        self.assertIn("merge-base", errors.getvalue())
        self.assertIn("历史", errors.getvalue())

    def test_unrelated_histories_fail_clearly_instead_of_skipping_the_gate(self):
        git(self.root, "checkout", "-q", "--orphan", "unrelated")
        git(self.root, "rm", "-q", "-rf", ".")
        (self.root / "orphan.txt").write_text("unrelated\n", encoding="utf-8")
        self.commit_all("unrelated")
        self.update_ref("unrelated")
        git(self.root, "checkout", "-q", "main")
        errors = io.StringIO()
        with redirect_stdout(io.StringIO()), redirect_stderr(errors):
            result = quality.main(["--base", "origin/unrelated"])
        self.assertEqual(result, 1)
        self.assertIn("origin/unrelated", errors.getvalue())
        self.assertIn("共同祖先", errors.getvalue())

    def test_the_explicit_base_controls_the_changed_files(self):
        source = self.root / "client" / "src" / "change.ts"
        source.parent.mkdir(parents=True)
        source.write_text("export const change = 1;\n", encoding="utf-8")
        self.commit_all("source")
        self.update_ref("main")
        docs = self.root / "docs" / "note.md"
        docs.parent.mkdir()
        docs.write_text("note\n", encoding="utf-8")
        self.commit_all("docs")
        output = io.StringIO()
        with mock.patch.object(quality, "viewer_binary", side_effect=ViewerMissing("viewer stop")) as viewer:
            with redirect_stdout(output), redirect_stderr(io.StringIO()):
                result = quality.main(["--base", "origin/pr-base"])
        self.assertEqual(result, 1)
        self.assertIn("自 origin/pr-base", output.getvalue())
        self.assertIn("改动 1 个业务源码文件", output.getvalue())
        viewer.assert_called_once()

    def test_use_existing_coverage_flag_is_forwarded_only_to_crap(self):
        source = self.root / "client" / "src" / "change.ts"
        source.parent.mkdir(parents=True)
        source.write_text("export const change = 1;\n", encoding="utf-8")
        self.commit_all("source")

        ran: list[list[str]] = []

        def fake_run(command: list[str]) -> subprocess.CompletedProcess:
            ran.append(list(command))
            return subprocess.CompletedProcess(command, 0, stdout="", stderr="")

        with (
            mock.patch.object(quality, "viewer_binary", return_value=BINARY),
            mock.patch.object(quality, "_run", side_effect=fake_run),
            redirect_stdout(io.StringIO()),
            redirect_stderr(io.StringIO()),
        ):
            self.assertEqual(quality.main(["--base", "origin/pr-base"]), 0)
            self.assertEqual(quality.main(["--base", "origin/pr-base", "--use-existing-coverage"]), 0)

        default_crap, default_dry, reused_crap, reused_dry = ran
        self.assertEqual(default_crap[1], "crap")
        self.assertNotIn("--use-existing-coverage", default_crap)
        self.assertEqual(default_dry[1], "dry")
        self.assertNotIn("--use-existing-coverage", default_dry)
        self.assertEqual(reused_crap[1], "crap")
        self.assertIn("--use-existing-coverage", reused_crap)
        self.assertEqual(reused_dry[1], "dry")
        self.assertNotIn("--use-existing-coverage", reused_dry)

    def test_test_only_branch_skips_viewer_binary_lookup(self):
        (self.root / "uml-quality.json").write_text(
            (Path(__file__).resolve().parents[2] / "uml-quality.json").read_text(encoding="utf-8"),
            encoding="utf-8",
        )
        for relative in (
            "client/src/ui/panel.test.tsx",
            "client/src/shell/testing/fakePort.ts",
            "client/src/mygo.ts",
        ):
            target = self.root / relative
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text("export const x = 1;\n", encoding="utf-8")
        self.commit_all("tests only")
        output = io.StringIO()
        with mock.patch.object(quality, "viewer_binary", side_effect=AssertionError("纯测试改动不应查找 uml-viewer")):
            with redirect_stdout(output), redirect_stderr(io.StringIO()):
                result = quality.main(["--base", "origin/pr-base"])
        self.assertEqual(result, 0)
        self.assertIn("没有改动业务源码，跳过", output.getvalue())


class ChangedFilesTest(unittest.TestCase):
    def test_committed_changes_then_worktree_deletion_and_rename_use_only_current_files(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            git(root, "init", "-q", "-b", "main")
            git(root, "config", "user.email", "t@example.com")
            git(root, "config", "user.name", "t")
            for name in ("edited.ts", "renamed.ts"):
                (root / name).write_text("base\n", encoding="utf-8")
            git(root, "add", ".")
            git(root, "commit", "-q", "-m", "base")
            base = subprocess.run(["git", "rev-parse", "HEAD"], cwd=root, capture_output=True,
                                  text=True, check=True, env=git_env()).stdout.strip()
            for name in ("edited.ts", "renamed.ts", "added.ts"):
                (root / name).write_text("committed change\n", encoding="utf-8")
            git(root, "add", ".")
            git(root, "commit", "-q", "-m", "change")
            # 提交以来有改动的旧路径，后来在工作区被删或改名；不能传给质量工具。
            (root / "edited.ts").unlink()
            (root / "added.ts").unlink()
            (root / "renamed.ts").rename(root / "current.ts")
            with mock.patch.dict(os.environ, git_env(), clear=True):
                self.assertEqual(changed_files(root, base), ["current.ts"])
            # 暂存 rename 后仍然只检查当前文件，不复活旧提交里的路径。
            git(root, "add", "-A")
            with mock.patch.dict(os.environ, git_env(), clear=True):
                self.assertEqual(changed_files(root, base), ["current.ts"])

    def test_committed_since_base_and_uncommitted_changes_count_but_deletions_do_not(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            # 模拟 pre-push：写临时仓库时这些变量必须被剥掉，否则提交落在真实仓库。
            polluted = {"GIT_DIR": str(root / "elsewhere.git"), "GIT_WORK_TREE": str(root / "elsewhere"),
                        "GIT_INDEX_FILE": str(root / "elsewhere.index")}
            with mock.patch.dict(os.environ, polluted):
                git(root, "init", "-q", "-b", "main")
                git(root, "config", "user.email", "t@example.com")
                git(root, "config", "user.name", "t")
                for name in ("kept.ts", "gone.ts", "edited.ts"):
                    (root / name).write_text("x\n", encoding="utf-8")
                git(root, "add", ".")
                git(root, "commit", "-q", "-m", "base")
                base = subprocess.run(["git", "rev-parse", "HEAD"], cwd=root, capture_output=True, text=True,
                                      env=git_env()).stdout.strip()
                (root / "edited.ts").write_text("y\n", encoding="utf-8")
                (root / "gone.ts").unlink()
                git(root, "commit", "-q", "-am", "work")
                (root / "kept.ts").write_text("uncommitted\n", encoding="utf-8")
                (root / "new dir").mkdir()
                (root / "new dir" / "fresh.ts").write_text("z\n", encoding="utf-8")
                # changed_files 的职责是读 root 指定的那个仓库，读的时候同样不能被套用别的 GIT_DIR。
                with mock.patch.dict(os.environ, git_env(), clear=True):
                    self.assertEqual(changed_files(root, base), ["edited.ts", "kept.ts", "new dir/fresh.ts"])


    def test_git_hook_environment_does_not_redirect_writes_out_of_the_temporary_repository(self):
        """pre-push 环境里跑这套测试时，提交只能落在临时目录，不能碰真实仓库（发布时实测踩到）。"""
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            elsewhere = root / "elsewhere.git"
            polluted = {"GIT_DIR": str(elsewhere), "GIT_WORK_TREE": str(root / "elsewhere"),
                        "GIT_INDEX_FILE": str(root / "elsewhere.index")}
            with mock.patch.dict(os.environ, polluted):
                git(root, "init", "-q", "-b", "main")
                git(root, "config", "user.email", "t@example.com")
                git(root, "config", "user.name", "t")
                (root / "kept.ts").write_text("x\n", encoding="utf-8")
                git(root, "add", ".")
                git(root, "commit", "-q", "-m", "base")
            self.assertTrue((root / ".git").is_dir())
            self.assertFalse(elsewhere.exists())
            self.assertFalse((root / "elsewhere.index").exists())
            head = subprocess.run(["git", "log", "-1", "--format=%s"], cwd=root, capture_output=True, text=True,
                                  env=git_env())
            self.assertEqual(head.stdout.strip(), "base")


if __name__ == "__main__":
    unittest.main()
