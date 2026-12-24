"""桌面验证入口：验证清单、参数转发、Windows 完整性预检与前端依赖校验。"""

import io
import itertools
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import verify
from verify import (
    CLIENT_TEST,
    DEBUG_BUILD,
    GO_TEST,
    INSTALL_HINT,
    INSTALL_RECORD,
    LINT_DEAD,
    PACKAGING_TESTS,
    PHASE2_MAX_WORKERS,
    QUALITY,
    QUALITY_SKIPPED_NOTICE,
    RACE,
    RACE_NOTICE,
    ROOT,
    TYPECHECK,
    commands,
    dependency_problems,
    dependencies_preflight,
    documentation_problems,
    integrity_problems,
    main,
    mygo_version_problems,
    preflight,
)

VERIFY = ROOT / "packaging" / "verify.py"

# 32 字节测试公钥的 base64（仅测试夹具，不是发布密钥）。
FIXTURE_PUBKEY = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8="
OTHER_PUBKEY = "ICEiIyQlJicoKSorLC0uLzAxMjM0NTY3ODk6Ozw9Pj8="


def fixture_updates_config(pubkey: str = FIXTURE_PUBKEY, url: str = "https://updates.kacha.invalid/updates",
                           changelog: str = "build/derived/updater-changelog.md", deltas: object = 0) -> str:
    deltas_text = "None" if deltas is None else str(deltas)
    return (
        "  updates: {\n"
        f'    url: "{url}",\n'
        f'    publicKey: "{pubkey}",\n'
        f'    changelog: "{changelog}",\n'
        f"    deltas: {deltas_text},\n"
        "  },\n"
    )


def write_publisher_key(root: Path, pubkey: str = FIXTURE_PUBKEY) -> None:
    target = root / "desktop" / "internal" / "updateservice" / "publisher_key.txt"
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text("# 测试公钥\n\n" + pubkey + "\n", encoding="utf-8")

LOCKED = {
    "": {"name": "kacha-client", "devDependencies": {"@playwright/test": "^1.65.1"}},
    "node_modules/@playwright/test": {"version": "1.65.1"},
}
INSTALLED = {"node_modules/@playwright/test": {"version": "1.65.1"}}


class VerificationCommandsTest(unittest.TestCase):
    def test_desktop_suite_runs_the_whole_ordered_gate(self):
        """完整门禁顺序：Phase 1（typecheck -> knip 隔离先跑）+ Phase 2（链 A 前端覆盖率单测 -> quality 复用覆盖率；链 B 打包单测 -> go test -> -race -> debug 构建）。

        断言整条有序清单（不是子集）：删、改或挪动任一步都会在这里挂掉，才抓得到门禁漂移。
        """
        self.assertEqual(commands([]), [
            ["npm", "--prefix", "client", "run", "typecheck"],
            ["npm", "--prefix", "client", "run", "lint:dead"],
            [
                "npm", "--prefix", "client", "test", "--",
                "--coverage", "--coverage.reporter=lcov", "--coverage.reportsDirectory=target/coverage",
            ],
            [sys.executable, "packaging/quality.py", "--use-existing-coverage"],
            [sys.executable, "-m", "unittest", "discover", "-s", "packaging/tests"],
            ["go", "test", "./..."],
            list(RACE),
            [sys.executable, "packaging/build_desktop.py", "--debug", "--skip-install"],
        ])

    def test_phase1_isolates_typecheck_and_knip_before_phase2_starts(self):
        """knip 瞬时内存高（ADR 0020 红线）：typecheck -> lint:dead 必须同步顺序跑完，再启动 Phase 2。"""
        events: list[tuple[str, list[str]]] = []
        lock = threading.Lock()

        def fake_run(command, **kwargs):
            key = list(command[1:])
            with lock:
                events.append(("start", key))
            if key in (TYPECHECK[1:], LINT_DEAD[1:]):
                time.sleep(0.02)
            with lock:
                events.append(("end", key))
            return subprocess.CompletedProcess(command, 0, stdout="", stderr="")

        with (
            mock.patch.object(verify, "preflight", return_value=0),
            mock.patch.object(verify, "tracked_tree_preflight", return_value=0),
            mock.patch.object(verify, "dependencies_preflight", return_value=0),
            mock.patch.object(verify, "documentation_preflight", return_value=0),
            mock.patch.object(verify, "race_toolchain_available", return_value=True),
            mock.patch.object(verify.shutil, "which", return_value="tool"),
            mock.patch("subprocess.run", side_effect=fake_run),
            mock.patch("sys.stdout", io.StringIO()),
        ):
            self.assertEqual(main([]), 0)

        typecheck_end = events.index(("end", TYPECHECK[1:]))
        knip_start = events.index(("start", LINT_DEAD[1:]))
        knip_end = events.index(("end", LINT_DEAD[1:]))
        self.assertLess(typecheck_end, knip_start)
        phase2_starts = [
            idx for idx, (kind, key) in enumerate(events)
            if kind == "start" and key not in (TYPECHECK[1:], LINT_DEAD[1:])
        ]
        self.assertEqual(len(phase2_starts), 6)
        self.assertTrue(all(idx > knip_end for idx in phase2_starts), events)

    def test_phase1_failure_stops_remaining_phase1_and_skips_phase2(self):
        """Phase 1 任一步失败时立即停止，后续 Phase 1 与全部 Phase 2 命令均标为未运行（前置失败）且不启动。"""
        all_commands = commands([])
        for failing, expected_ran in (
            (TYPECHECK, [TYPECHECK[1:]]),
            (LINT_DEAD, [TYPECHECK[1:], LINT_DEAD[1:]]),
        ):
            with self.subTest(failing=failing):
                started: list[list[str]] = []

                def fake_run(command, **kwargs):
                    key = list(command[1:])
                    started.append(key)
                    code = 1 if key == failing[1:] else 0
                    return subprocess.CompletedProcess(command, code, stdout="", stderr="")

                out = io.StringIO()
                with (
                    mock.patch.object(verify, "preflight", return_value=0),
                    mock.patch.object(verify, "tracked_tree_preflight", return_value=0),
                    mock.patch.object(verify, "dependencies_preflight", return_value=0),
                    mock.patch.object(verify, "documentation_preflight", return_value=0),
                    mock.patch.object(verify, "race_toolchain_available", return_value=True),
                    mock.patch.object(verify.shutil, "which", return_value="tool"),
                    mock.patch("subprocess.run", side_effect=fake_run),
                    mock.patch("sys.stdout", out),
                ):
                    self.assertEqual(main([]), 1)

                self.assertEqual(started, expected_ran)
                summary = out.getvalue().split("=== 汇总", 1)[1]
                self.assertIn(f"失败  {' '.join(failing)}", summary)
                skipped_start = all_commands.index(failing) + 1
                for skipped in all_commands[skipped_start:]:
                    self.assertIn(f"未运行（前置失败）  {' '.join(skipped)} (0.0s)", summary)
                self.assertIn("总耗时", summary)

    def test_phase2_runs_all_steps_with_bounded_concurrency(self):
        """Phase 2 受控并发（max_workers=2）：全部步骤都会跑，并发度不超过上限，汇总顺序稳定。"""
        barrier = threading.Barrier(PHASE2_MAX_WORKERS, timeout=5)
        lock = threading.Lock()
        active = 0
        peak = 0
        started: list[list[str]] = []

        def fake_run(command, **kwargs):
            nonlocal active, peak
            key = list(command[1:])
            with lock:
                started.append(key)
                if key not in (TYPECHECK[1:], LINT_DEAD[1:]):
                    active += 1
                    peak = max(peak, active)
            try:
                if key in (CLIENT_TEST[1:], PACKAGING_TESTS[1:]):
                    barrier.wait()
                return subprocess.CompletedProcess(command, 0, stdout="", stderr="")
            finally:
                if key not in (TYPECHECK[1:], LINT_DEAD[1:]):
                    with lock:
                        active -= 1

        out = io.StringIO()
        with (
            mock.patch.object(verify, "preflight", return_value=0),
            mock.patch.object(verify, "tracked_tree_preflight", return_value=0),
            mock.patch.object(verify, "dependencies_preflight", return_value=0),
            mock.patch.object(verify, "documentation_preflight", return_value=0),
            mock.patch.object(verify, "race_toolchain_available", return_value=True),
            mock.patch.object(verify.shutil, "which", return_value="tool"),
            mock.patch("subprocess.run", side_effect=fake_run),
            mock.patch("sys.stdout", out),
        ):
            self.assertEqual(main([]), 0)

        self.assertEqual(len(started), 8)
        self.assertEqual(peak, PHASE2_MAX_WORKERS)
        summary = out.getvalue().split("=== 汇总", 1)[1]
        positions = [summary.index(" ".join(cmd)) for cmd in commands([])]
        self.assertEqual(positions, sorted(positions))
        self.assertIn("总耗时", summary)

    def test_vitest_failure_skips_quality_without_marking_it_passed(self):
        """前端单测失败时，不跑依赖其覆盖率的 quality，且在汇总中明确标为未运行，绝不静默通过。"""
        started: list[list[str]] = []

        def fake_run(command, **kwargs):
            key = list(command[1:])
            started.append(key)
            code = 1 if key == CLIENT_TEST[1:] else 0
            return subprocess.CompletedProcess(command, code, stdout="", stderr="")

        out = io.StringIO()
        with (
            mock.patch.object(verify, "preflight", return_value=0),
            mock.patch.object(verify, "tracked_tree_preflight", return_value=0),
            mock.patch.object(verify, "dependencies_preflight", return_value=0),
            mock.patch.object(verify, "documentation_preflight", return_value=0),
            mock.patch.object(verify, "race_toolchain_available", return_value=True),
            mock.patch.object(verify.shutil, "which", return_value="tool"),
            mock.patch("subprocess.run", side_effect=fake_run),
            mock.patch("sys.stdout", out),
        ):
            self.assertEqual(main([]), 1)

        report = out.getvalue()
        self.assertNotIn(QUALITY[1:], started)
        self.assertIn(QUALITY_SKIPPED_NOTICE, report)
        self.assertIn(f"失败  {' '.join(CLIENT_TEST)}", report)
        self.assertIn(f"未运行（前置失败）  {' '.join(QUALITY)}", report)
        self.assertNotIn(f"通过  {' '.join(QUALITY)}", report)

    def test_no_argument_can_bring_mutation_back_into_the_gate(self):
        """#193：任何参数组合都不许再拼出 --mutate（本机 commit limit 只有 23,060 MB，跑它会整机崩溃）。

        同时覆盖「默认就跑质量门禁」与「--quality 也跑质量门禁」两条契约（原 :47 / :51 已并入此处）。
        """
        self.assertIn(QUALITY, commands([]))
        self.assertIn(QUALITY, commands(["--quality"]))
        for argv in ([], ["--quality"], ["--base", "origin/main"], ["--quality", "--base", "origin/main"]):
            self.assertFalse([command for command in commands(argv) if "--mutate" in command], argv)

    def test_the_concurrency_proof_runs_race_on_diagnostics_only(self):
        """#229 的验收要求用 -race 证明诊断导出与日志记录并发安全。

        整仓跑 -race 太慢且本机内存有限，所以只定向 diagnostics；这条断言同时保证它没被
        删掉、没被放宽成整仓，也没有多出第二个 -race 步骤。
        """
        race = [command for command in commands([]) if "-race" in command]
        self.assertEqual(len(race), 1, race)
        self.assertEqual(race[0], ["go", "test", "-race", "./desktop/internal/diagnostics/..."])
        self.assertNotIn("./...", race[0])

    def test_a_missing_c_toolchain_is_announced_and_does_not_fail_the_gate(self):
        """本机没有 C 工具链时 -race 跑不了：门禁要大声说「未运行」，既不静默跳过也不误报失败。"""
        started: list[list[str]] = []

        def fake_run(command, **kwargs):
            started.append(list(command))
            return subprocess.CompletedProcess(command, 0)

        out = io.StringIO()
        with (
            mock.patch.object(verify, "preflight", return_value=0),
            mock.patch.object(verify, "tracked_tree_preflight", return_value=0),
            mock.patch.object(verify, "dependencies_preflight", return_value=0),
            mock.patch.object(verify, "documentation_preflight", return_value=0),
            mock.patch.object(verify, "race_toolchain_available", return_value=False),
            mock.patch.object(verify.shutil, "which", return_value="tool"),
            mock.patch("subprocess.run", side_effect=fake_run),
            mock.patch("sys.stdout", out),
        ):
            self.assertEqual(main([]), 0)
        report = out.getvalue()
        self.assertFalse([command for command in started if "-race" in command], started)
        self.assertIn(RACE_NOTICE, report)
        self.assertIn(f"未运行  {' '.join(RACE)}", report)

    def test_the_race_step_really_runs_when_a_c_toolchain_exists(self):
        """有工具链（例如 CI）时这条不是摆设：真的以 -race 跑 diagnostics 包。"""
        started: list[list[str]] = []

        def fake_run(command, **kwargs):
            started.append(list(command))
            return subprocess.CompletedProcess(command, 0)

        out = io.StringIO()
        with (
            mock.patch.object(verify, "preflight", return_value=0),
            mock.patch.object(verify, "tracked_tree_preflight", return_value=0),
            mock.patch.object(verify, "dependencies_preflight", return_value=0),
            mock.patch.object(verify, "documentation_preflight", return_value=0),
            mock.patch.object(verify, "race_toolchain_available", return_value=True),
            mock.patch.object(verify.shutil, "which", return_value="tool"),
            mock.patch("subprocess.run", side_effect=fake_run),
            mock.patch("sys.stdout", out),
        ):
            self.assertEqual(main([]), 0)
        raced = [command for command in started if "-race" in command]
        self.assertEqual(len(raced), 1, raced)
        # main 用 which 解析出的可执行文件替换 argv[0]，其余参数原样。
        self.assertEqual(raced[0][1:], RACE[1:])
        self.assertIn(f"通过  {' '.join(RACE)}", out.getvalue())

    def test_an_explicit_base_is_forwarded_to_the_gate(self):
        selected = commands(["--quality", "--base", "origin/pr-base"])
        self.assertIn([*QUALITY, "--base", "origin/pr-base"], selected)

    def test_retired_e2e_flag_is_rejected(self):
        with mock.patch("sys.stderr"), self.assertRaises(SystemExit) as caught:
            commands(["--e2e"])
        self.assertEqual(caught.exception.code, 2)

    def test_preflight_flag_checks_without_running_the_suite(self):
        run = subprocess.run([sys.executable, str(VERIFY), "--preflight"], capture_output=True, text=True, errors="replace", timeout=60)
        self.assertIn(run.returncode, (0, 2), run.stderr)
        self.assertNotIn("===", run.stdout)


def write_mygo_version_files(root: Path, version: str = "1.0.0-beta.15") -> None:
    """写入四处一致的 MyGo 钉版夹具（供预检测试在此基础上制造单点漂移）。"""
    (root / "packaging").mkdir(parents=True, exist_ok=True)
    (root / "packaging" / "build_desktop.py").write_text(
        f'MYGO_VERSION = "{version}"\n', encoding="utf-8"
    )
    (root / "go.mod").write_text(
        f"module example.com/kacha\n\ngo 1.27.3\n\nrequire (\n\tgithub.com/egoist/mygo v{version}\n)\n\n"
        "tool github.com/egoist/mygo/cmd/mygo\n",
        encoding="utf-8",
    )
    (root / "client").mkdir(parents=True, exist_ok=True)
    (root / "client" / "package.json").write_text(
        json.dumps({"dependencies": {"mygo-runtime": version}}), encoding="utf-8"
    )
    (root / "client" / "package-lock.json").write_text(
        json.dumps({
            "packages": {
                "": {"dependencies": {"mygo-runtime": version}},
                "node_modules/mygo-runtime": {"version": version},
            }
        }),
        encoding="utf-8",
    )


class MyGoVersionGateTest(unittest.TestCase):
    """#315：四处 MyGo 版本必须精确一致；任一处漂移、范围前缀或缺 tool 指令都在构建前拒绝。"""

    def test_consistent_fixture_and_real_repository_pass(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            write_mygo_version_files(root)
            self.assertEqual(mygo_version_problems(root), [])
        self.assertEqual(mygo_version_problems(ROOT), [])

    def test_each_single_point_drift_is_reported(self):
        mutations = {
            "build_constant": lambda r: (r / "packaging" / "build_desktop.py").write_text(
                'MYGO_VERSION = "1.0.0-beta.14"\n', encoding="utf-8"),
            "build_constant_missing": lambda r: (r / "packaging" / "build_desktop.py").write_text(
                'OTHER = "1"\n', encoding="utf-8"),
            "gomod_require": lambda r: (r / "go.mod").write_text(
                (r / "go.mod").read_text(encoding="utf-8").replace("v1.0.0-beta.15", "v1.0.0-beta.14"),
                encoding="utf-8"),
            "gomod_tool_missing": lambda r: (r / "go.mod").write_text(
                (r / "go.mod").read_text(encoding="utf-8").replace(
                    "tool github.com/egoist/mygo/cmd/mygo\n", ""),
                encoding="utf-8"),
            "package_caret_range": lambda r: (r / "client" / "package.json").write_text(
                json.dumps({"dependencies": {"mygo-runtime": "^1.0.0-beta.15"}}), encoding="utf-8"),
            "package_tilde_range": lambda r: (r / "client" / "package.json").write_text(
                json.dumps({"dependencies": {"mygo-runtime": "~1.0.0-beta.15"}}), encoding="utf-8"),
            "package_version_drift": lambda r: (r / "client" / "package.json").write_text(
                json.dumps({"dependencies": {"mygo-runtime": "1.0.0-beta.16"}}), encoding="utf-8"),
            "lockfile_version_drift": lambda r: (r / "client" / "package-lock.json").write_text(
                json.dumps({"packages": {"node_modules/mygo-runtime": {"version": "1.0.0-beta.16"}}}),
                encoding="utf-8"),
            "lockfile_entry_missing": lambda r: (r / "client" / "package-lock.json").write_text(
                json.dumps({"packages": {}}), encoding="utf-8"),
        }
        for name, mutate in mutations.items():
            with self.subTest(case=name):
                with tempfile.TemporaryDirectory() as tmp:
                    root = Path(tmp)
                    write_mygo_version_files(root)
                    mutate(root)
                    self.assertNotEqual(mygo_version_problems(root), [], f"{name} 漂移未被检出")

    def test_non_object_or_non_dict_json_is_reported_without_attribute_error(self):
        mutations = {
            "package_top_list": (Path("client/package.json"), "[]"),
            "package_top_null": (Path("client/package.json"), "null"),
            "package_top_string": (Path("client/package.json"), '"1.0.0-beta.15"'),
            "package_deps_list": (Path("client/package.json"), '{"dependencies": ["mygo-runtime"]}'),
            "package_deps_string": (Path("client/package.json"), '{"dependencies": "1.0.0-beta.15"}'),
            "lock_top_list": (Path("client/package-lock.json"), "[1, 2]"),
            "lock_top_null": (Path("client/package-lock.json"), "null"),
            "lock_packages_list": (Path("client/package-lock.json"), '{"packages": []}'),
            "lock_entry_string": (
                Path("client/package-lock.json"),
                '{"packages": {"node_modules/mygo-runtime": "1.0.0-beta.15"}}',
            ),
        }
        for name, (relative, raw) in mutations.items():
            with self.subTest(case=name):
                with tempfile.TemporaryDirectory() as tmp:
                    root = Path(tmp)
                    write_mygo_version_files(root)
                    (root / relative).write_text(raw, encoding="utf-8")
                    problems = mygo_version_problems(root)
                    self.assertNotEqual(problems, [], f"{name} 非对象 JSON 未被检出")

    def test_preflight_non_object_json_returns_2_without_traceback(self):
        for relative in (Path("client/package.json"), Path("client/package-lock.json")):
            with self.subTest(relative=str(relative)):
                with tempfile.TemporaryDirectory() as tmp:
                    root = Path(tmp)
                    write_mygo_version_files(root)
                    (root / relative).write_text("[]", encoding="utf-8")
                    with (
                        mock.patch.object(verify, "ROOT", root),
                        mock.patch.object(verify, "integrity_problems", return_value=[]),
                        mock.patch.object(verify, "tracked_tree_preflight", return_value=0),
                        mock.patch("subprocess.run", side_effect=AssertionError("预检失败时不应启动任何子进程")),
                        mock.patch("sys.stdout", new_callable=io.StringIO),
                        mock.patch("sys.stderr", new_callable=io.StringIO) as stderr,
                    ):
                        self.assertEqual(main(["--preflight"]), 2)
                    self.assertIn("MyGo 跨文件版本一致性预检失败", stderr.getvalue())

    def test_preflight_stops_build_before_any_command_on_drift(self):
        for argv in ([], ["--tasks", "packaging"], ["--tasks", "build", "--preflight"]):
            with self.subTest(argv=argv):
                with tempfile.TemporaryDirectory() as tmp:
                    root = Path(tmp)
                    write_mygo_version_files(root)
                    (root / "client" / "package.json").write_text(
                        json.dumps({"dependencies": {"mygo-runtime": "^1.0.0-beta.15"}}),
                        encoding="utf-8",
                    )
                    with (
                        mock.patch.object(verify, "ROOT", root),
                        mock.patch.object(verify, "integrity_problems", return_value=[]),
                        mock.patch.object(verify, "tracked_tree_preflight", return_value=0),
                        mock.patch("subprocess.run", side_effect=AssertionError("版本漂移时不应启动构建或测试命令")),
                        mock.patch("sys.stdout", new_callable=io.StringIO),
                        mock.patch("sys.stderr", new_callable=io.StringIO) as stderr,
                    ):
                        self.assertEqual(main(list(argv)), 2)
                    self.assertIn("mygo-runtime", stderr.getvalue())


def client_tree(root: Path, locked: dict, installed: dict | None, on_disk: tuple[str, ...] = ()) -> Path:
    """造一份 lockfile / 安装记录 / node_modules；installed 为 None 表示没装过依赖。"""
    client = root / "client"
    node_modules = client / "node_modules"
    node_modules.mkdir(parents=True, exist_ok=True)
    (client / "package-lock.json").write_text(json.dumps({"packages": locked}), encoding="utf-8")
    if installed is not None:
        (node_modules / ".package-lock.json").write_text(json.dumps({"packages": installed}), encoding="utf-8")
    for relative in on_disk:
        manifest = client / relative / "package.json"
        manifest.parent.mkdir(parents=True, exist_ok=True)
        manifest.write_text("{}", encoding="utf-8")
    return root


class DocumentationGateTest(unittest.TestCase):
    """#211：文档与唯一版本源必须一起变更。"""

    @staticmethod
    def make_tree(root: Path, *, version: str = "2.0.0", changelog_version: str | None = None,
                  adr: bool = True, glossary: bool = True,
                  token_docs: bool = True, legacy_server_token: bool = False,
                  legacy_changelog_token: bool = False) -> None:
        (root / "mygo.config.ts").write_text(
            f'export default {{\n  version: "{version}",\n' + fixture_updates_config() + "};\n",
            encoding="utf-8")
        write_publisher_key(root)
        heading = changelog_version or version
        item = "- 修复了本地画板保存问题。"
        if legacy_changelog_token:
            item += " 服务端必须配置统一写 token 才能接收反馈。"
        (root / "docs" / "release").mkdir(parents=True, exist_ok=True)
        (root / "docs" / "release" / "changelog.md").write_text(
            f"<!-- 当前版本在最前 -->\n\n# {heading}\n\n## 修复\n\n{item}\n", encoding="utf-8")
        (root / "docs" / "adr").mkdir(parents=True, exist_ok=True)
        if adr:
            adr_text = (
                "# 0027\n反馈是可选联网能力，核心画板离线可用，不依赖远端应用服务；桌面使用本机授权直连 Gitea。\n"
            )
            if token_docs:
                adr_text += "提交反馈时由用户自带 Gitea token，权限限于 kacha-feedback 仓库的建 issue、评论/标签与附件；桌面直连 Gitea，核心画板仍离线可用。\n"
            (root / "docs" / "adr" / "0027-feedback-is-optional.md").write_text(adr_text, encoding="utf-8")
        glossary_text = "# Kacha\n\n**反馈**：用户主动提交的内容。\n_Avoid_：工单、报障\n\n"
        if token_docs:
            glossary_text += (
                "\n**用户自带 token**：用户本人的 Gitea 写凭据，权限限于 kacha-feedback 仓库的建 issue、"
                "写评论/标签与上传附件；只由桌面本机服务直接用于 Gitea API 鉴权。\n"
                "_Avoid_：服务端 token、统一写凭据\n"
            )
        if not glossary:
            glossary_text = "# Kacha\n"
        (root / "GLOSSARY.md").write_text(glossary_text, encoding="utf-8")
        readme_text = "# Kacha\n\n## 反馈\n\n首屏反馈入口可附带脱敏诊断包。\n"
        if token_docs:
            readme_text += (
                "提交反馈时使用用户自带的 Gitea token，需要它对 kacha-feedback 仓库有建 issue、"
                "写评论/标签与上传附件的权限；桌面直连 Gitea，核心画板离线可用。\n"
            )
        if legacy_server_token:
            readme_text += "服务端必须配置统一写 token 才能接收反馈。\n"
        (root / "README.md").write_text(readme_text, encoding="utf-8")

    def test_current_docs_pass_the_gate(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            self.make_tree(root)
            self.assertEqual(documentation_problems(root), [])

    def test_the_real_repository_docs_pass_the_gate(self):
        """真实仓库文档必须过门禁：合成树的用例证明规则，这一条防止真身漂移（不只在 CI 真跑 verify 时才发现）。"""
        self.assertEqual(documentation_problems(ROOT), [])

    def test_version_drift_from_the_single_declaration_is_reported(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            self.make_tree(root, changelog_version="2.0.1")
            problems = documentation_problems(root)
            self.assertTrue(any("2.0.0" in problem and "2.0.1" in problem for problem in problems), problems)

    def test_missing_user_owned_token_statements_are_reported(self):
        """#260：文档必须说清 token 由用户自带、桌面直连、权限范围与核心仍离线。"""
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            self.make_tree(root, token_docs=False)
            problems = documentation_problems(root)
            self.assertTrue(any("GLOSSARY.md" in problem for problem in problems), problems)
            self.assertTrue(any("README.md" in problem for problem in problems), problems)
            self.assertTrue(any("ADR 0027" in problem for problem in problems), problems)

    def test_server_side_token_requirement_is_reported(self):
        """#214：服务端统一写 token 的要求不再成立，文档或 changelog 出现即失败。"""
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            self.make_tree(root, legacy_server_token=True)
            problems = documentation_problems(root)
            self.assertTrue(any("README.md" in problem and "统一写 token" in problem for problem in problems), problems)
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            self.make_tree(root, legacy_changelog_token=True)
            problems = documentation_problems(root)
            self.assertTrue(any("changelog.md" in problem and "统一写 token" in problem for problem in problems), problems)

    def test_changelog_review_failure_is_reported(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            self.make_tree(root)
            changelog = root / "docs" / "release" / "changelog.md"
            changelog.write_text(
                "# 2.0.0\n\n## 修复\n\n- 修复 token 过期后无法发送反馈的问题。\n",
                encoding="utf-8",
            )
            problems = documentation_problems(root)
            self.assertTrue(any("当前版本审查失败" in problem for problem in problems), problems)

    def test_missing_adr_and_glossary_terms_are_reported(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            self.make_tree(root, adr=False, glossary=False)
            problems = documentation_problems(root)
            self.assertTrue(any("ADR 0027" in problem for problem in problems), problems)
            self.assertTrue(any("GLOSSARY.md" in problem for problem in problems), problems)

    def test_documentation_gate_stops_the_suite_before_any_command(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            self.make_tree(root, changelog_version="9.9.9")
            with (
                mock.patch.object(verify, "ROOT", root),
                mock.patch.object(verify, "integrity_problems", return_value=[]),
                mock.patch.object(verify, "mygo_version_problems", return_value=[]),
                mock.patch.object(verify, "tracked_tree_preflight", return_value=0),
                mock.patch.object(verify, "dependencies_preflight", return_value=0),
                mock.patch("subprocess.run", side_effect=AssertionError("不应继续跑命令")),
                mock.patch("sys.stderr", new_callable=mock.MagicMock) as stderr,
                mock.patch("sys.stdout", new_callable=mock.MagicMock),
            ):
                self.assertEqual(main([]), 2)
            self.assertIn("文档与版本门禁失败", "".join(str(call.args[0]) for call in stderr.write.call_args_list))


class UpdaterPublicKeyGateTest(unittest.TestCase):
    """#316 AC1：updates.publicKey 与内置公钥逐字一致、URL 与派生说明路径合规，在构建前拦截漂移。"""

    def test_valid_fixture_and_real_repository_pass(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            DocumentationGateTest.make_tree(root)
            self.assertEqual(documentation_problems(root), [])
        self.assertEqual(documentation_problems(ROOT), [])

    def test_each_config_or_public_key_drift_is_reported(self):
        mutations = {
            "public_key_wrong_value": lambda r: (
                r / "mygo.config.ts"
            ).write_text(
                'export default {\n  version: "2.0.0",\n' + fixture_updates_config(pubkey=OTHER_PUBKEY) + "};\n",
                encoding="utf-8",
            ),
            "public_key_extra_space_not_verbatim": lambda r: (
                r / "mygo.config.ts"
            ).write_text(
                'export default {\n  version: "2.0.0",\n' + fixture_updates_config(pubkey=" " + FIXTURE_PUBKEY) + "};\n",
                encoding="utf-8",
            ),
            "public_key_file_drift": lambda r: write_publisher_key(r, OTHER_PUBKEY),
            "updates_missing": lambda r: (r / "mygo.config.ts").write_text(
                'export default {\n  version: "2.0.0",\n};\n', encoding="utf-8"),
            "url_not_https": lambda r: (r / "mygo.config.ts").write_text(
                'export default {\n  version: "2.0.0",\n'
                + fixture_updates_config(url="http://updates.kacha.invalid/updates") + "};\n",
                encoding="utf-8",
            ),
            "url_has_query": lambda r: (r / "mygo.config.ts").write_text(
                'export default {\n  version: "2.0.0",\n'
                + fixture_updates_config(url="https://updates.kacha.invalid/updates?channel=stable") + "};\n",
                encoding="utf-8",
            ),
            "url_is_manifest_file_not_directory": lambda r: (r / "mygo.config.ts").write_text(
                'export default {\n  version: "2.0.0",\n'
                + fixture_updates_config(url="https://updates.kacha.invalid/update-windows-amd64.json") + "};\n",
                encoding="utf-8",
            ),
            "deltas_not_zero": lambda r: (r / "mygo.config.ts").write_text(
                'export default {\n  version: "2.0.0",\n' + fixture_updates_config(deltas=3) + "};\n",
                encoding="utf-8",
            ),
            "changelog_not_derived_build_path": lambda r: (r / "mygo.config.ts").write_text(
                'export default {\n  version: "2.0.0",\n'
                + fixture_updates_config(changelog="docs/release/release-notes.md") + "};\n",
                encoding="utf-8",
            ),
            "publisher_key_file_missing": lambda r: (
                r / "desktop" / "internal" / "updateservice" / "publisher_key.txt"
            ).unlink(),
        }
        for name, mutate in mutations.items():
            with self.subTest(case=name):
                with tempfile.TemporaryDirectory() as tmp:
                    root = Path(tmp)
                    DocumentationGateTest.make_tree(root)
                    mutate(root)
                    problems = documentation_problems(root)
                    self.assertNotEqual(problems, [], f"{name} 漂移未被 documentation_problems 检出")
                    self.assertTrue(any("updates" in p or "publicKey" in p or "publisher_key" in p for p in problems), problems)

    def test_public_key_drift_stops_preflight_and_full_suite_before_any_subprocess(self):
        for argv in (["--preflight"], [], ["--tasks", "docs"], ["--tasks", "build", "--preflight"]):
            with self.subTest(argv=argv):
                with tempfile.TemporaryDirectory() as tmp:
                    root = Path(tmp)
                    DocumentationGateTest.make_tree(root)
                    write_publisher_key(root, OTHER_PUBKEY)
                    with (
                        mock.patch.object(verify, "ROOT", root),
                        mock.patch.object(verify, "integrity_problems", return_value=[]),
                        mock.patch.object(verify, "mygo_version_problems", return_value=[]),
                        mock.patch.object(verify, "tracked_tree_preflight", return_value=0),
                        mock.patch.object(verify, "dependencies_preflight", return_value=0),
                        mock.patch("subprocess.run", side_effect=AssertionError("公钥漂移时不应启动任何子进程")),
                        mock.patch("sys.stdout", new_callable=io.StringIO),
                        mock.patch("sys.stderr", new_callable=io.StringIO) as stderr,
                    ):
                        self.assertEqual(main(list(argv)), 2)
                    self.assertIn("publicKey", stderr.getvalue())


class DependencyPreflightTest(unittest.TestCase):
    def test_install_matching_the_lockfile_passes(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = client_tree(Path(tmp), LOCKED, INSTALLED, ("node_modules/@playwright/test",))
            with mock.patch("subprocess.run", side_effect=AssertionError("检查依赖不应启动进程")):
                self.assertEqual(dependency_problems(root), [])
            self.assertEqual(dependencies_preflight(root), 0)

    def test_lockfile_newer_than_the_install_reports_the_missing_package(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = client_tree(Path(tmp), LOCKED, {}, ())
            self.assertEqual(dependency_problems(root), ["缺少 @playwright/test"])
            with mock.patch("sys.stderr", new_callable=mock.MagicMock) as stderr:
                self.assertEqual(dependencies_preflight(root), 2)
            report = "".join(str(call.args[0]) for call in stderr.write.call_args_list)
            self.assertIn("缺少 @playwright/test", report)
            self.assertIn("package-lock.json", report)
            self.assertIn(INSTALL_HINT, report)

    def test_drifted_version_reports_both_versions(self):
        outdated = {"node_modules/@playwright/test": {"version": "1.50.0"}}
        with tempfile.TemporaryDirectory() as tmp:
            root = client_tree(Path(tmp), LOCKED, outdated, ("node_modules/@playwright/test",))
            self.assertEqual(dependency_problems(root), ["@playwright/test 是 1.50.0，lockfile 要 1.65.1"])

    def test_platform_optional_packages_need_not_be_installed(self):
        locked = {**LOCKED, "node_modules/@oxc-parser/binding-linux-x64-gnu": {"version": "1.0.0", "optional": True}}
        with tempfile.TemporaryDirectory() as tmp:
            root = client_tree(Path(tmp), locked, INSTALLED, ("node_modules/@playwright/test",))
            self.assertEqual(dependency_problems(root), [])

    def test_missing_install_record_reports_uninstalled_dependencies(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = client_tree(Path(tmp), LOCKED, None, ())
            self.assertEqual(dependency_problems(root), ["client/node_modules 未按 lockfile 安装"])

    def test_a_truncated_install_record_is_reported_as_damaged(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = client_tree(Path(tmp), LOCKED, {}, ("node_modules/@playwright/test",))
            (root / INSTALL_RECORD).write_text("{", encoding="utf-8")
            self.assertEqual(dependency_problems(root), ["client/node_modules/.package-lock.json 无法解析，安装记录已损坏"])

    def test_a_stale_install_stops_the_suite_before_any_command(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = client_tree(Path(tmp), LOCKED, {}, ())
            with (
                mock.patch.object(verify, "ROOT", root),
                mock.patch.object(verify, "integrity_problems", return_value=[]),
                mock.patch.object(verify, "mygo_version_problems", return_value=[]),
                mock.patch.object(verify, "tracked_tree_preflight", return_value=0),
                mock.patch("subprocess.run", side_effect=AssertionError("不应继续跑命令")),
                mock.patch("sys.stderr", new_callable=mock.MagicMock) as stderr,
                mock.patch("sys.stdout", new_callable=mock.MagicMock) as stdout,
            ):
                self.assertEqual(main([]), 2)
            self.assertNotIn("===", "".join(str(call.args[0]) for call in stdout.write.call_args_list))
            self.assertIn("已跳过", "".join(str(call.args[0]) for call in stderr.write.call_args_list))

    @unittest.skipUnless((ROOT / INSTALL_RECORD).is_file(), "本机未安装前端依赖，无法验证真实树")
    def test_a_real_satisfied_install_is_not_a_false_positive(self):
        self.assertEqual(dependency_problems(ROOT), [])


@unittest.skipUnless(os.name == "nt", "完整性标签只在 Windows 上存在")
class IntegrityPreflightTest(unittest.TestCase):
    def test_low_labelled_root_reports_desktop_outputs_without_creating_them(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            subprocess.run(["icacls", str(root), "/setintegritylevel", "(OI)(CI)L"], check=True, capture_output=True)
            with mock.patch.object(verify, "mygo_version_problems", return_value=[]):
                self.assertEqual(integrity_problems(root), [root / "build", root / "client" / "target"])
                self.assertEqual(preflight(root), 2)
            self.assertFalse((root / "build").exists())
            self.assertFalse((root / "client").exists())

    def test_medium_build_outputs_pass(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "build").mkdir()
            with mock.patch.object(verify, "mygo_version_problems", return_value=[]):
                self.assertEqual(integrity_problems(root), [])
                self.assertEqual(preflight(root), 0)


class TaskSelectionTest(unittest.TestCase):
    """#291 第二阶段：`verify.py --tasks` 任务选择、条件预检、汇总状态与退出码（公开入口验证）。"""

    ALL_8 = [list(TYPECHECK), list(LINT_DEAD), list(CLIENT_TEST), list(QUALITY),
             list(PACKAGING_TESTS), list(GO_TEST), list(RACE), list(DEBUG_BUILD)]

    def _run_main_with_fake_commands(self, argv, fail=(), race=True, preflight_rc=0, deps_rc=0, docs_rc=0):
        started: list[list[str]] = []
        lock = threading.Lock()

        def fake_run(command, **kwargs):
            key = list(command[1:])
            with lock:
                started.append(key)
            code = 1 if any(key == list(f[1:]) for f in fail) else 0
            return subprocess.CompletedProcess(command, code, stdout="", stderr="")

        out = io.StringIO()
        deps_mock = mock.MagicMock(return_value=deps_rc)
        with (
            mock.patch.object(verify, "preflight", return_value=preflight_rc) as pre_mock,
            mock.patch.object(verify, "tracked_tree_preflight", return_value=0),
            mock.patch.object(verify, "dependencies_preflight", deps_mock),
            mock.patch.object(verify, "documentation_preflight", return_value=docs_rc) as doc_mock,
            mock.patch.object(verify, "race_toolchain_available", return_value=race),
            mock.patch.object(verify.shutil, "which", return_value="tool"),
            mock.patch("subprocess.run", side_effect=fake_run),
            mock.patch("sys.stdout", out),
        ):
            code = main(list(argv))
        return code, started, out.getvalue(), pre_mock, deps_mock, doc_mock

    def test_ci_plan_commands_for_tasks_reads_verify_task_commands(self):
        """单一来源守卫：公开 ci_plan.commands_for_tasks 动态读取 verify.TASK_COMMANDS，而非维护副本。"""
        import ci_plan

        custom = (["python", "custom-build.py"],)
        with mock.patch.dict(verify.TASK_COMMANDS, {"build": custom}):
            self.assertEqual(ci_plan.commands_for_tasks(["build"]), [["python", "custom-build.py"]])
            self.assertEqual(
                ci_plan.commands_for_tasks(["build", "e2e"]),
                [["python", "custom-build.py"], ci_plan.E2E_COMMAND],
            )

    def test_commands_for_each_task_group_exact(self):
        expected = {
            "docs": [],
            "frontend": [list(TYPECHECK), list(LINT_DEAD), list(CLIENT_TEST), list(QUALITY)],
            "backend": [list(GO_TEST), list(RACE)],
            "packaging": [list(PACKAGING_TESTS)],
            "build": [list(DEBUG_BUILD)],
            "e2e": [],  # verify.py 自身不跑 e2e，由 workflow 的独立步骤执行
        }
        for group, want in expected.items():
            with self.subTest(group=group):
                self.assertEqual(commands(["--tasks", group]), want)
        self.assertEqual(commands(["--tasks", "docs,e2e"]), [])

    def test_commands_mixed_tasks_deduplicate_and_keep_canonical_order(self):
        self.assertEqual(commands(["--tasks", "build,backend,backend"]), [list(GO_TEST), list(RACE), list(DEBUG_BUILD)])
        self.assertEqual(
            commands(["--tasks", "packaging,backend,frontend,frontend"]),
            [list(TYPECHECK), list(LINT_DEAD), list(CLIENT_TEST), list(QUALITY),
             list(PACKAGING_TESTS), list(GO_TEST), list(RACE)],
        )
        quality_with_base = [*QUALITY, "--base", "abc123def"]
        self.assertEqual(
            commands(["--tasks", "build,frontend", "--base", "abc123def"]),
            [list(TYPECHECK), list(LINT_DEAD), list(CLIENT_TEST), quality_with_base, list(DEBUG_BUILD)],
        )

    def test_invalid_tasks_exit_with_parser_error_code_2(self):
        invalid = ["", ",", "docs,", ",docs", "docs,,backend", "docs, docs", "quality", "foo", "E2E", "docs quality"]
        for raw in invalid:
            with self.subTest(raw=raw):
                with mock.patch("sys.stderr", io.StringIO()), self.assertRaises(SystemExit) as ctx:
                    commands(["--tasks", raw])
                self.assertEqual(ctx.exception.code, 2)

        # 公开 CLI 子进程真实退出码也是 2，且不执行任何验证命令或输出汇总
        for raw in ("", "docs,", "quality", "foo"):
            run = subprocess.run(
                [sys.executable, str(VERIFY), "--tasks", raw],
                capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=30,
            )
            self.assertEqual(run.returncode, 2, (raw, run.stdout, run.stderr))
            self.assertNotIn("===", run.stdout)

    def test_no_tasks_combination_can_produce_mutate_or_quality_without_client_test(self):
        groups = ("docs", "frontend", "backend", "packaging", "build", "e2e")
        for flags in itertools.product([False, True], repeat=len(groups)):
            chosen = [g for g, on in zip(groups, flags) if on]
            for extra in ([], ["--quality"], ["--base", "origin/main"]):
                argv = ["--tasks", ",".join(chosen), *extra] if chosen else ["--tasks", *extra]
                # 空串本身属于非法（上面已测），这里跳过 chosen 为空的组合
                if not chosen:
                    continue
                selected = commands(argv)
                flat = [part for cmd in selected for part in cmd]
                self.assertNotIn("--mutate", flat, argv)
                qualities = [i for i, cmd in enumerate(selected) if cmd[:2] == QUALITY[:2]]
                clients = [i for i, cmd in enumerate(selected) if cmd == CLIENT_TEST]
                for qi in qualities:
                    self.assertTrue(clients and clients[0] < qi, (argv, selected))

    def test_tasks_docs_without_node_modules_runs_docs_preflight_only_without_thread_pool(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            DocumentationGateTest.make_tree(root)
            (root / "client").mkdir(exist_ok=True)
            (root / "client" / "package-lock.json").write_text(
                json.dumps({"packages": LOCKED}), encoding="utf-8"
            )
            # 确认当前临时树确实没有安装前端依赖（真实 dependencies_preflight 会返回 2）
            self.assertNotEqual(dependencies_preflight(root), 0)

            for argv in (["--tasks", "docs"], ["--tasks", "docs", "--preflight"], ["--tasks", "docs,e2e"]):
                with self.subTest(argv=argv):
                    out = io.StringIO()
                    with (
                        mock.patch.object(verify, "ROOT", root),
                        mock.patch.object(verify, "integrity_problems", return_value=[]),
                        mock.patch.object(verify, "mygo_version_problems", return_value=[]),
                        mock.patch.object(verify, "tracked_tree_preflight", return_value=0),
                        mock.patch.object(
                            verify,
                            "ThreadPoolExecutor",
                            side_effect=AssertionError("选中命令为空不应创建 ThreadPoolExecutor"),
                        ),
                        mock.patch("subprocess.run", side_effect=AssertionError("纯 docs 不应启动子进程命令")),
                        mock.patch("sys.stdout", out),
                    ):
                        self.assertEqual(main(list(argv)), 0)
                    report = out.getvalue()
                    self.assertIn("文档与完整性预检：通过", report)
                    if "--preflight" in argv:
                        self.assertNotIn("=== 汇总", report)
                    else:
                        summary = report.split("=== 汇总", 1)[1]
                        self.assertIn("文档与完整性预检：通过", summary)
                        self.assertNotIn("通过  ", summary)
                        self.assertNotIn("前置失败", summary)
                        self.assertEqual(summary.count("未运行（计划未选择）"), 8)
                        for cmd in self.ALL_8:
                            self.assertIn(f"未运行（计划未选择）  {' '.join(cmd)} (0.0s)", summary)

    def test_tasks_docs_documentation_gate_failure_returns_2_and_stops(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            DocumentationGateTest.make_tree(root, changelog_version="9.9.9")
            with (
                mock.patch.object(verify, "ROOT", root),
                mock.patch.object(verify, "integrity_problems", return_value=[]),
                mock.patch.object(verify, "mygo_version_problems", return_value=[]),
                mock.patch.object(verify, "tracked_tree_preflight", return_value=0),
                mock.patch("subprocess.run", side_effect=AssertionError("文档门禁失败不应启动子进程命令")),
                mock.patch("sys.stderr", io.StringIO()),
                mock.patch("sys.stdout", io.StringIO()),
            ):
                self.assertEqual(main(["--tasks", "docs"]), 2)
            # 纯 docs 同样始终执行 integrity preflight：完整性标签失败也返回 2
            with tempfile.TemporaryDirectory() as tmp2:
                root2 = Path(tmp2)
                DocumentationGateTest.make_tree(root2)
                with (
                    mock.patch.object(verify, "ROOT", root2),
                    mock.patch.object(verify, "preflight", return_value=2),
                    mock.patch.object(verify, "tracked_tree_preflight", return_value=0),
                    mock.patch("subprocess.run", side_effect=AssertionError("完整性预检失败不应启动子进程命令")),
                    mock.patch("sys.stdout", io.StringIO()),
                ):
                    self.assertEqual(main(["--tasks", "docs"]), 2)

    def test_tasks_frontend_or_build_without_node_modules_fails_dependencies_preflight(self):
        for tasks in ("docs,frontend", "docs,backend,build", "frontend", "build"):
            with self.subTest(tasks=tasks):
                with tempfile.TemporaryDirectory() as tmp:
                    root = Path(tmp)
                    DocumentationGateTest.make_tree(root)
                    client_tree(root, LOCKED, None)  # 有 lockfile、无 node_modules
                    out = io.StringIO()
                    with (
                        mock.patch.object(verify, "ROOT", root),
                        mock.patch.object(verify, "integrity_problems", return_value=[]),
                        mock.patch.object(verify, "mygo_version_problems", return_value=[]),
                        mock.patch.object(verify, "tracked_tree_preflight", return_value=0),
                        mock.patch("subprocess.run", side_effect=AssertionError("依赖预检失败不应启动命令")),
                        mock.patch("sys.stderr", io.StringIO()),
                        mock.patch("sys.stdout", out),
                    ):
                        self.assertEqual(main(["--tasks", tasks]), 2)
                    self.assertNotIn("===", out.getvalue())

    def test_tasks_pure_backend_and_packaging_skip_dependencies_preflight_call(self):
        for tasks, ran in (
            ("backend", [GO_TEST, RACE]),
            ("packaging", [PACKAGING_TESTS]),
            ("docs,packaging,backend", [PACKAGING_TESTS, GO_TEST, RACE]),
        ):
            with self.subTest(tasks=tasks):
                code, started, report, _, deps_mock, _ = self._run_main_with_fake_commands(
                    ["--tasks", tasks], race=True
                )
                self.assertEqual(code, 0)
                deps_mock.assert_not_called()
                self.assertEqual(started, [c[1:] for c in ran])
                for cmd in ran:
                    self.assertIn(f"通过  {' '.join(cmd)}", report)
                for cmd in self.ALL_8:
                    if cmd not in ran:
                        self.assertIn(f"未运行（计划未选择）  {' '.join(cmd)} (0.0s)", report)

    def test_tasks_phase1_failure_marks_selected_prereq_failed_and_unselected_plan_unselected(self):
        code, started, report, *_ = self._run_main_with_fake_commands(["--tasks", "docs,frontend"], fail=(TYPECHECK,))
        self.assertEqual(code, 1)
        self.assertEqual(started, [TYPECHECK[1:]], "Phase 1 失败后不应再启动后续命令")
        summary = report.split("=== 汇总", 1)[1]
        self.assertIn(f"失败  {' '.join(TYPECHECK)}", summary)
        for cmd in (LINT_DEAD, CLIENT_TEST, QUALITY):
            self.assertIn(f"未运行（前置失败）  {' '.join(cmd)} (0.0s)", summary)
            self.assertNotIn(f"未运行（计划未选择）  {' '.join(cmd)}", summary)
        for cmd in (PACKAGING_TESTS, GO_TEST, RACE, DEBUG_BUILD):
            self.assertIn(f"未运行（计划未选择）  {' '.join(cmd)} (0.0s)", summary)
            self.assertNotIn(f"未运行（前置失败）  {' '.join(cmd)}", summary)
            self.assertNotIn(f"通过  {' '.join(cmd)}", summary)
        positions = [summary.index(" ".join(c)) for c in self.ALL_8]
        self.assertEqual(positions, sorted(positions), "汇总应按规范顺序输出全部 8 条命令")

    def test_tasks_successful_subset_only_runs_selected_and_marks_rest_plan_unselected(self):
        code, started, report, _, deps_mock, _ = self._run_main_with_fake_commands(
            ["--tasks", "docs,backend,build"], race=True
        )
        self.assertEqual(code, 0)
        deps_mock.assert_called_once()  # 含 build 必须检查前端依赖
        self.assertEqual(started, [GO_TEST[1:], RACE[1:], DEBUG_BUILD[1:]])
        summary = report.split("=== 汇总", 1)[1]
        for cmd in (GO_TEST, RACE, DEBUG_BUILD):
            self.assertIn(f"通过  {' '.join(cmd)}", summary)
        for cmd in (TYPECHECK, LINT_DEAD, CLIENT_TEST, QUALITY, PACKAGING_TESTS):
            self.assertIn(f"未运行（计划未选择）  {' '.join(cmd)} (0.0s)", summary)
            self.assertNotIn(f"通过  {' '.join(cmd)}", summary)

    def test_tasks_selected_race_without_c_toolchain_marks_not_run_and_still_passes(self):
        code, started, report, *_ = self._run_main_with_fake_commands(["--tasks", "docs,backend"], race=False)
        self.assertEqual(code, 0)
        self.assertEqual(started, [GO_TEST[1:]])
        summary = report.split("=== 汇总", 1)[1]
        self.assertIn(f"通过  {' '.join(GO_TEST)}", summary)
        self.assertIn(f"未运行  {' '.join(RACE)}", summary)
        self.assertNotIn(f"未运行（计划未选择）  {' '.join(RACE)}", summary)
        self.assertNotIn(f"通过  {' '.join(RACE)}", summary)

    def test_quality_summary_with_base_has_exactly_one_matching_line(self):
        """带 --base 的 QUALITY 汇总唯一 owner：默认全量与分档模式共用同一键回填，且汇总中 packaging/quality.py 恰好 1 行。"""
        base = "abc1234def"
        quality_base = [*QUALITY, "--base", base]
        canonical = [
            TYPECHECK, LINT_DEAD, CLIENT_TEST, quality_base,
            PACKAGING_TESTS, GO_TEST, RACE, DEBUG_BUILD,
        ]
        # 每条 case 给出 8 个规范位置各自的期望状态（对应 canonical 中的 8 条带 --base 命令）
        cases = [
            # (label, argv, fail_cmds, expected_rc, expected_8_states)
            ("默认-成功", ["--base", base], (), 0, ["通过"] * 8),
            ("默认-QUALITY命令失败", ["--base", base], (quality_base,), 1, ["通过", "通过", "通过", "失败", "通过", "通过", "通过", "通过"]),
            ("默认-LCOV前置失败", ["--base", base], (CLIENT_TEST,), 1, ["通过", "通过", "失败", "未运行（前置失败）", "通过", "通过", "通过", "通过"]),
            ("分档frontend-成功", ["--tasks", "docs,frontend", "--base", base], (), 0, ["通过", "通过", "通过", "通过", "未运行（计划未选择）", "未运行（计划未选择）", "未运行（计划未选择）", "未运行（计划未选择）"]),
            ("分档frontend-QUALITY命令失败", ["--tasks", "docs,frontend", "--base", base], (quality_base,), 1, ["通过", "通过", "通过", "失败", "未运行（计划未选择）", "未运行（计划未选择）", "未运行（计划未选择）", "未运行（计划未选择）"]),
            ("分档frontend-LCOV前置失败", ["--tasks", "docs,frontend", "--base", base], (CLIENT_TEST,), 1, ["通过", "通过", "失败", "未运行（前置失败）", "未运行（计划未选择）", "未运行（计划未选择）", "未运行（计划未选择）", "未运行（计划未选择）"]),
            ("分档未选frontend", ["--tasks", "docs,backend", "--base", base], (), 0, ["未运行（计划未选择）", "未运行（计划未选择）", "未运行（计划未选择）", "未运行（计划未选择）", "未运行（计划未选择）", "通过", "通过", "未运行（计划未选择）"]),
        ]
        for label, argv, fail_cmds, expected_rc, expected_states in cases:
            with self.subTest(scenario=label):
                code, started, report, _, deps_mock, _ = self._run_main_with_fake_commands(argv, fail=fail_cmds)
                self.assertEqual(code, expected_rc, report)
                summary = report.split("=== 汇总", 1)[1]

                # 解析汇总命令行 "<状态>  <命令> (<耗时>s)"（排除「文档与完整性预检：通过」与「总耗时」）
                parsed: list[tuple[str, str]] = []
                for line in summary.splitlines():
                    if "  " in line and line.endswith("s)"):
                        state, body = line.split("  ", 1)
                        parsed.append((state, body[: body.rfind(" (")]))

                # 汇总恰为规范顺序的 8 条带 --base 命令与各自精确预期状态（不多行、不残留不带 --base 的行、不误标）
                expected_pairs = [
                    (expected_state, " ".join(cmd))
                    for expected_state, cmd in zip(expected_states, canonical)
                ]
                self.assertEqual(parsed, expected_pairs, f"{label} 汇总不符：\n{summary}")

                # 显式核对 packaging/quality.py 在汇总中恰好 1 行且以预期状态与完整带 --base 命令开头
                quality_lines = [line for line in summary.splitlines() if "packaging/quality.py" in line]
                self.assertEqual(len(quality_lines), 1, f"QUALITY 汇总行必须恰好 1 条，实际 {quality_lines}")
                expected_state = expected_states[3]
                self.assertTrue(
                    quality_lines[0].startswith(f"{expected_state}  {' '.join(quality_base)} (") and quality_lines[0].endswith("s)"),
                    quality_lines[0],
                )

                # 实际启动记录与期望状态一致（计划未选择/前置失败绝不能执行质量命令）
                quality_tail = quality_base[1:]
                if expected_state in ("通过", "失败"):
                    self.assertIn(quality_tail, started)
                else:
                    self.assertNotIn(quality_tail, started)
                    self.assertNotIn(QUALITY[1:], started)

                if argv[0:1] == ["--tasks"] and argv[1] == "docs,backend":
                    deps_mock.assert_not_called()


class TrackedTreePreflightTest(unittest.TestCase):
    """#314：跟踪树卫生预检在默认模式与所有 --tasks 分档公共预检中执行，并在跑验证命令前拦截退役路径。"""

    def test_main_runs_tracked_tree_preflight_for_default_and_all_task_plans(self):
        plans = [
            [],
            ["--preflight"],
            ["--tasks", "docs"],
            ["--tasks", "docs,frontend"],
            ["--tasks", "docs,backend"],
            ["--tasks", "docs,packaging"],
            ["--tasks", "docs,e2e"],
        ]
        for extra in plans:
            with self.subTest(argv=extra):
                with (
                    mock.patch.object(verify, "preflight", return_value=0),
                    mock.patch.object(verify, "tracked_tree_preflight", return_value=2) as tree_mock,
                    mock.patch.object(verify, "dependencies_preflight", return_value=0),
                    mock.patch.object(verify, "documentation_preflight", return_value=0),
                    mock.patch("subprocess.run", side_effect=AssertionError("跟踪树门禁失败不应启动验证子进程")),
                    mock.patch("sys.stderr", io.StringIO()),
                    mock.patch("sys.stdout", io.StringIO()),
                ):
                    self.assertEqual(main(list(extra)), 2)
                    tree_mock.assert_called_once_with(verify.ROOT)

    def test_forbidden_paths_miss_packaging_task_but_still_fail_public_preflight(self):
        """评审回归：ci_plan 不给这些路径分 packaging 任务，verify.py --tasks 公共预检仍必须真实拦截。"""
        import ci_plan

        offenders = [
            "client/src/tauri.conf.json",
            "desktop/internal/localstore/testdata/example.rs",
            "desktop/internal/localstore/testdata/Cargo.lock",
        ]
        for relative in offenders:
            with self.subTest(relative=relative):
                plan = ci_plan.classify_paths([("A", "000000", "100644", [relative])])
                self.assertNotIn("packaging", plan["tasks"], "用例前提：该路径本身不选中 packaging 任务组")
                with tempfile.TemporaryDirectory() as tmp:
                    root = Path(tmp)
                    subprocess.run(["git", "init", "-q"], cwd=root, check=True)
                    DocumentationGateTest.make_tree(root)
                    target = root / relative
                    target.parent.mkdir(parents=True, exist_ok=True)
                    target.write_text("forbidden", encoding="utf-8")
                    subprocess.run(["git", "add", relative], cwd=root, check=True)

                    err = io.StringIO()
                    with (
                        mock.patch.object(verify, "ROOT", root),
                        mock.patch.object(verify, "integrity_problems", return_value=[]),
                        mock.patch.object(verify, "mygo_version_problems", return_value=[]),
                        mock.patch("sys.stderr", err),
                        mock.patch("sys.stdout", io.StringIO()),
                    ):
                        self.assertEqual(main(["--tasks", ",".join(plan["tasks"]), "--preflight"]), 2)
                    self.assertIn(relative, err.getvalue())

                    # 同仓干净跟踪列表时同一入口通过预检
                    subprocess.run(["git", "reset", "-q", "--", relative], cwd=root, check=True)
                    target.unlink()
                    with (
                        mock.patch.object(verify, "ROOT", root),
                        mock.patch.object(verify, "integrity_problems", return_value=[]),
                        mock.patch.object(verify, "mygo_version_problems", return_value=[]),
                        mock.patch("sys.stderr", io.StringIO()),
                        mock.patch("sys.stdout", io.StringIO()),
                    ):
                        self.assertEqual(main(["--tasks", ",".join(plan["tasks"]), "--preflight"]), 0)

    def test_git_ls_files_failure_is_not_silently_skipped(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)  # 非 git 目录
            with mock.patch("sys.stderr", io.StringIO()):
                self.assertEqual(verify.tracked_tree_preflight(root), 2)


if __name__ == "__main__":
    unittest.main()
