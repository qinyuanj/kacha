import base64
import json
import os
from pathlib import Path
import shutil
import stat
import subprocess
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import build_desktop  # noqa: E402

PACKAGING = Path(__file__).resolve().parents[1]
REPO_ROOT = Path(__file__).resolve().parents[2]

# 夹具公钥独立于仓库真实发布公钥：只测「两处逐字一致」门禁，不依赖发布私钥。
FIXTURE_PUBKEY = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8="

CONFIG = (
    'export default {\n  name: "Kacha",\n  version: "0.1.0",\n'
    '  updates: {\n'
    '    url: "https://updates.kacha.invalid/updates",\n'
    f'    publicKey: "{FIXTURE_PUBKEY}",\n'
    '    changelog: "build/derived/updater-changelog.md",\n'
    '    deltas: 0,\n'
    '  },\n'
    '};\n'
)

VALID_CHANGELOG = "# 0.1.0\n\n## 新增\n\n- 一条。\n"
VALID_SIG2 = base64.b64encode(bytes(range(64))).decode("ascii")


def write_stub(tools: Path, name: str, body: str) -> None:
    """在 tools 下放一个名为 name 的命令桩，用当前 Python 执行 body。"""
    script = tools / f"{name}.py"
    script.write_text(body, encoding="utf-8")
    if os.name == "nt":
        (tools / f"{name}.cmd").write_text(f'@"{sys.executable}" "%~dp0{name}.py" %*\r\n', encoding="utf-8")
    else:
        launcher = tools / name
        launcher.write_text(f"#!{sys.executable}\n" + body, encoding="utf-8")
        launcher.chmod(launcher.stat().st_mode | stat.S_IXUSR)


def make_repo(
    root: Path,
    changelog: str = VALID_CHANGELOG,
    mygo_cli_output: str = "mygo 1.0.0-beta.15",
    config: str = CONFIG,
) -> dict[str, str]:
    """最小仓库：打包脚本与门禁模块、桌面清单、更新说明，与会写产物、记下调用参数的 go 桩。

    门禁规则本身在 test_release_gate 里测，这里只测入口：门禁不通过就不构建。
    """
    (root / "packaging").mkdir()
    for name in ("build_desktop.py", "release_gate.py"):
        shutil.copy2(PACKAGING / name, root / "packaging" / name)
    (root / "mygo.config.ts").write_text(config, encoding="utf-8")
    key_file = root / "desktop" / "internal" / "updateservice" / "publisher_key.txt"
    key_file.parent.mkdir(parents=True, exist_ok=True)
    key_file.write_text("# 测试公钥\n\n" + FIXTURE_PUBKEY + "\n", encoding="utf-8")
    (root / "docs" / "release").mkdir(parents=True)
    (root / "docs" / "release" / "changelog.md").write_text(changelog, encoding="utf-8")
    (root / "client").mkdir()
    tools = root / "tools"
    tools.mkdir()
    log = (root / "calls.log").as_posix()
    write_stub(
        tools,
        "npm",
        "import sys\n"
        "from pathlib import Path\n"
        f"open({log!r}, 'a').write('npm ' + ' '.join(sys.argv[1:]) + '\\n')\n",
    )
    write_stub(
        tools,
        "go",
        "import os, sys\n"
        "import subprocess\n"
        "from pathlib import Path\n"
        f"open({log!r}, 'a').write('env GOOS=' + os.environ.get('GOOS', '') + ' GOARCH=' + os.environ.get('GOARCH', '') + ' CGO_ENABLED=' + os.environ.get('CGO_ENABLED', '') + '\\n')\n"
        f"open({log!r}, 'a').write(' '.join(sys.argv[1:]) + '\\n')\n"
        "args = sys.argv[1:]\n"
        "if args[:1] == ['run'] and 'verifyrelease' in ' '.join(args):\n"
        "    if '-check-descriptor' in args:\n"
        "        real = os.environ.get('REAL_VERIFYRELEASE_EXE', '')\n"
        "        if not real:\n"
        "            sys.stderr.write('REAL_VERIFYRELEASE_EXE not set for -check-descriptor\\n')\n"
        "            sys.exit(2)\n"
        "        idx = next(i for i, a in enumerate(args) if a.endswith('verifyrelease'))\n"
        "        done = subprocess.run([real, *args[idx + 1:]], capture_output=True, text=True, encoding='utf-8', errors='replace')\n"
        "        sys.stdout.write(done.stdout)\n"
        "        sys.stderr.write(done.stderr)\n"
        "        sys.exit(done.returncode)\n"
        "    if '-check-private-key' in args and os.environ.get('REAL_PRECHECK') == '1':\n"
        "        real = os.environ.get('REAL_VERIFYRELEASE_EXE', '')\n"
        "        if not real:\n"
        "            sys.stderr.write('REAL_VERIFYRELEASE_EXE not set for -check-private-key\\n')\n"
        "            sys.exit(2)\n"
        "        idx = next(i for i, a in enumerate(args) if a.endswith('verifyrelease'))\n"
        "        done = subprocess.run([real, *args[idx + 1:]], capture_output=True, text=True, encoding='utf-8', errors='replace')\n"
        "        sys.stdout.write(done.stdout)\n"
        "        sys.stderr.write(done.stderr)\n"
        "        sys.exit(done.returncode)\n"
        "    if os.environ.get('STUB_PRECHECK_FAIL') == '1':\n"
        "        sys.stderr.write('precheck failed (stub)\\n')\n"
        "        sys.exit(1)\n"
        "    sys.exit(0)\n"
        "if args[:1] == ['version']:\n"
        "    print('go version go1.27.3 windows/amd64')\n"
        "elif args[:3] == ['tool', 'mygo', 'version']:\n"
        f"    print({mygo_cli_output!r})\n"
        "else:\n"
        "    base = args[args.index('-o') + 1] if '-o' in args else 'build'\n"
        "    out = Path(base) / 'windows-amd64'\n"
        "    out.mkdir(parents=True, exist_ok=True)\n"
        "    (out / 'Kacha.exe').write_bytes(b'exe')\n"
        "    if '-debug' not in args and '-skip-installer' not in args:\n"
        "        (out / 'kacha-setup-0.1.0-amd64.exe').write_bytes(b'installer')\n"
        "    print('  √ Built Kacha 0.1.0 in 6.8s')\n",
    )
    return dict(os.environ, PATH=f"{tools}{os.pathsep}{os.environ['PATH']}", PYTHONIOENCODING="utf-8")


def run_build(root: Path, env: dict[str, str], *args: str) -> subprocess.CompletedProcess:
    return subprocess.run(
        [sys.executable, str(root / "packaging" / "build_desktop.py"), *args],
        cwd=root,
        env=env,
        capture_output=True,
        text=True,
        encoding="utf-8",
    )


def assert_prints_produced_exe(case: unittest.TestCase, root: Path, stdout: str) -> None:
    """断言脚本打印的正是它实际产出的 exe。

    只核对仓库内的相对位置（build/windows-amd64/Kacha.exe）并确认该文件确实存在，
    不比对临时目录的绝对路径：在 Windows runner 上，构建子进程经 __file__.resolve()
    得到的临时目录可能与测试进程拼成不同的用户段（如 RUNNER~1 与 runneradmin），
    绝对路径字符串不同却指向同一个产物，按字符串相等断言会误报失败。
    """
    relative_exe = os.path.join("build", "windows-amd64", "Kacha.exe")
    printed = [
        line.split("客户端：", 1)[1].strip()
        for line in stdout.splitlines()
        if "客户端：" in line
    ]
    case.assertTrue(printed, f"脚本没有打印客户端路径：{stdout!r}")
    case.assertTrue(
        printed[0].endswith(relative_exe),
        f"打印的路径不是产出的 exe（应以 {relative_exe} 结尾）：{printed[0]!r}",
    )
    produced = root / relative_exe
    case.assertTrue(produced.exists(), f"打印的产物不存在：{produced}")


class VersionParsingTest(unittest.TestCase):
    """版本解析：从命令输出里取出要记录的那一段，读不到就是 None。"""

    def test_mygo_version_constant_is_exact_beta15(self):
        self.assertEqual(build_desktop.MYGO_VERSION, "1.0.0-beta.15")

    def test_mygo_version_missing(self):
        self.assertIsNone(build_desktop.parse_mygo_version(""))
        self.assertIsNone(build_desktop.parse_mygo_version("mygo 1.0"))
        self.assertIsNone(build_desktop.parse_mygo_version("mygo beta.15"))

    def test_mygo_version_preserves_prerelease_suffix(self):
        self.assertEqual(build_desktop.parse_mygo_version("mygo 1.0.0-beta.15"), "1.0.0-beta.15")
        self.assertEqual(build_desktop.parse_mygo_version("  mygo 1.0.0-beta.15 \r\n"), "1.0.0-beta.15")
        self.assertEqual(build_desktop.parse_mygo_version("mygo 1.2.3-rc.1"), "1.2.3-rc.1")
        self.assertEqual(build_desktop.parse_mygo_version("mygo 0.11.1"), "0.11.1")

    def test_mygo_version_rejects_unanchored_or_trailing_garbage_tokens(self):
        for output in (
            "mygo 1.0.0-beta.15+custom",
            "mygo 1.0.0-beta.15.",
            "mygo 1.0.0-beta.15!",
            "mygo 1.0.0-beta.15_foo",
            "mygo 1.0.0-beta.15 extra",
            "prefix mygo 1.0.0-beta.15",
            "mygo\n1.0.0-beta.15",
        ):
            with self.subTest(output=output):
                self.assertIsNone(build_desktop.parse_mygo_version(output))

    def test_go_version_missing(self):
        self.assertIsNone(build_desktop.parse_go_version("something else"))

    def test_webview2_version(self):
        output = "\nHKEY_LOCAL_MACHINE\\SOFTWARE\\WOW6432Node\\Microsoft\\EdgeUpdate\\Clients\\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}\n    pv    REG_SZ    158.0.4370.21\n\n"
        self.assertEqual(build_desktop.parse_webview2_version(output), "158.0.4370.21")

    def test_webview2_missing(self):
        self.assertIsNone(build_desktop.parse_webview2_version("错误: 系统找不到指定的注册表项或值。"))


class BuildDesktopGateTest(unittest.TestCase):
    """打包入口在构建前过门禁：更新说明缺当前版本就拒绝，构建命令一次都不跑。"""

    def test_rejects_without_release_notes(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            env = make_repo(root, "# 0.0.9\n\n## 修复\n\n- 旧版本的一条。\n")
            result = run_build(root, env)
            self.assertNotEqual(result.returncode, 0, result.stdout)
            self.assertIn("更新说明", result.stderr)
            self.assertIn("0.1.0", result.stderr)
            self.assertFalse((root / "build" / "windows-amd64" / "Kacha.exe").exists())
            self.assertFalse((root / "calls.log").exists(), "门禁失败前不应运行任何构建命令")

    def test_rejects_when_only_commented_out_section_exists(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            env = make_repo(root, "<!--\n# 0.1.0\n\n## 新增\n\n- 未定稿。\n-->\n\n# 0.0.9\n\n## 修复\n\n- 旧。\n")
            result = run_build(root, env, "--debug", "--skip-install")
            self.assertNotEqual(result.returncode, 0, result.stdout)
            self.assertIn("更新说明", result.stderr)
            self.assertFalse((root / "calls.log").exists(), "注释里的版本节不得触发构建")

    def test_rejects_when_review_fails_before_any_build_command(self):
        bad_notes = {
            "technical_term": "# 0.1.0\n\n## 修复\n\n- 修复 token 过期的问题。\n",
            "over_72_chars": "# 0.1.0\n\n## 改进\n\n- " + "长" * 73 + "\n",
            "over_5_items": "# 0.1.0\n\n## 新增\n\n" + "\n".join(f"- 第 {i} 条。" for i in range(6)) + "\n",
        }
        for name, changelog in bad_notes.items():
            with self.subTest(case=name):
                with tempfile.TemporaryDirectory() as tmp:
                    root = Path(tmp)
                    env = make_repo(root, changelog)
                    result = run_build(root, env, "--debug", "--skip-install")
                    self.assertNotEqual(result.returncode, 0, result.stdout)
                    self.assertIn("审查", result.stderr)
                    self.assertFalse((root / "calls.log").exists(), f"{name} 审查失败不得执行构建命令")

    def test_rejects_public_key_drift_before_any_build_command(self):
        bad_config = CONFIG.replace(FIXTURE_PUBKEY, "ICEiIyQlJicoKSorLC0uLzAxMjM0NTY3ODk6Ozw9Pj8=")
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            env = make_repo(root, config=bad_config)
            result = run_build(root, env, "--debug", "--skip-install")
            self.assertNotEqual(result.returncode, 0, result.stdout)
            self.assertIn("publicKey", result.stderr)
            self.assertFalse((root / "calls.log").exists(), "公钥漂移不得执行任何构建命令")

    def test_rejects_nonliteral_or_ambiguous_updates_before_build(self):
        for config in (
            CONFIG.replace("deltas: 0", "deltas: 0.5"),
            CONFIG.replace("deltas: 0", "deltas: false"),
            CONFIG.replace(f'publicKey: "{FIXTURE_PUBKEY}"', f'publicKey: "{FIXTURE_PUBKEY}", publicKey: "different"'),
            CONFIG.replace('version: "0.1.0"', 'Version: "0.1.0"'),
            CONFIG.replace('version: "0.1.0"', 'version: "0.1.0", VERSION: "0.1.0"'),
            CONFIG.replace("updates: {", "Updates: {"),
            CONFIG.replace(f'publicKey: "{FIXTURE_PUBKEY}"', f'PublicKey: "{FIXTURE_PUBKEY}"'),
            CONFIG.replace("deltas: 0", "DELTAS: 0"),
            CONFIG.replace('version: "0.1.0"', 'version: "0.1.0", "ver\u017fion": "9.9.9"'),
            CONFIG.replace("deltas: 0", 'deltas: 0, "delta\u017f": 1'),
            CONFIG.replace(f'publicKey: "{FIXTURE_PUBKEY}"', f'publicKey: "{FIXTURE_PUBKEY}", "public\u212aey": "other"'),
        ):
            with self.subTest(config=config), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                result = run_build(root, make_repo(root, config=config), "--debug", "--skip-install")
                self.assertNotEqual(result.returncode, 0, result.stdout)
                self.assertFalse((root / "calls.log").exists())


class DerivedUpdaterChangelogTest(unittest.TestCase):
    """#316 AC2：build_desktop.py 每次构建前从 changelog.md 派生说明写到忽略目录并核对一致。"""

    def test_writes_derived_file_matching_source_section_with_demoted_headings(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            changelog = (
                "<!-- 顶部注释 # 9.9.9 -->\n\n# 0.1.0\n\n## 新增\n\n- 第一条。\n\n## 改进\n\n- 第二条。\n\n"
                "# 0.0.9\n\n## 修复\n\n- 历史条目。\n"
            )
            env = make_repo(root, changelog)
            result = run_build(root, env, "--debug", "--skip-install")
            self.assertEqual(result.returncode, 0, result.stderr)
            derived = root / "build" / "derived" / "updater-changelog.md"
            self.assertTrue(derived.is_file(), "构建前应写出派生更新说明")
            expected = "## 0.1.0\n\n### 新增\n\n- 第一条。\n\n### 改进\n\n- 第二条。\n"
            self.assertEqual(derived.read_bytes(), expected.encode("utf-8"))
            self.assertFalse((root / "docs" / "release" / "release-notes-0.1.0.md").exists())

    def test_real_repo_config_uses_derived_path_and_gitignored_directory(self):
        config_text = (REPO_ROOT / "mygo.config.ts").read_text(encoding="utf-8")
        self.assertIn('changelog: "build/derived/updater-changelog.md"', config_text)
        # 派生文件位于 .gitignore 忽略的 build/ 下，仓库中不提交手写第二份说明。
        ignored = subprocess.run(
            ["git", "check-ignore", "-q", "build/derived/updater-changelog.md"],
            cwd=REPO_ROOT, check=False,
        )
        self.assertEqual(ignored.returncode, 0, "build/derived/updater-changelog.md 必须被 .gitignore 忽略")
        tracked = subprocess.run(
            ["git", "ls-files", "build", "docs/release"],
            cwd=REPO_ROOT, capture_output=True, text=True, check=True,
        ).stdout.splitlines()
        for rel in tracked:
            self.assertNotIn("release-notes-", rel, f"仓库不得跟踪手写第二份说明文件：{rel}")
            self.assertFalse(rel.startswith("build/"), f"派生构建产物不得被跟踪：{rel}")

class BuildDesktopTest(unittest.TestCase):
    """打包入口：跑固定版本的 CLI，记录版本，写出产物路径与构建记录。"""

    def test_records_versions_and_prints_exe(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            env = make_repo(root)
            result = run_build(root, env)
            self.assertEqual(result.returncode, 0, result.stderr)
            exe = root / "build" / "windows-amd64" / "Kacha.exe"
            self.assertTrue(exe.exists())
            # 不比对临时目录的绝对路径（见 assert_prints_produced_exe）：runner 上两个进程
            # 可能把同一临时根拼成不同的用户段，绝对路径字符串相等并不代表产物不同。
            assert_prints_produced_exe(self, root, result.stdout)

            info = json.loads((root / "build" / "windows-amd64" / "build-info.json").read_text(encoding="utf-8"))
            self.assertEqual(info["app"], "Kacha")
            self.assertEqual(info["version"], "0.1.0")
            self.assertEqual(info["mygo"], "1.0.0-beta.15")
            self.assertEqual(info["go"], "go1.27.3")
            self.assertIn("webview2", info)
            self.assertEqual(info["platform"], "windows/amd64")
            self.assertEqual(info["exe"], "build/windows-amd64/Kacha.exe")

    def test_release_build_uses_the_native_installer(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            env = make_repo(root)
            result = run_build(root, env)
            self.assertEqual(result.returncode, 0, result.stderr)
            calls = (root / "calls.log").read_text(encoding="utf-8").splitlines()
            build = [line for line in calls if line.startswith("tool mygo build")]
            self.assertEqual(len(build), 1, calls)
            self.assertIn("-platform windows/amd64", build[0])
            self.assertNotIn("-skip-installer", build[0])
            self.assertIn("kacha-setup-0.1.0-amd64.exe", (root / "build" / "windows-amd64" / "build-info.json").read_text(encoding="utf-8"))

    def test_fails_when_the_installer_is_missing(self):
        """正式构建必须产出当前用户安装器：缺了就失败，不能把「没有安装器」当成功（build_desktop.py 的安装器守卫）。"""
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            env = make_repo(root)
            # 让 go 桩不产出安装器：模拟构建没打出当前用户安装器的情形。
            stub = root / "tools" / "go.py"
            stub.write_text(
                stub.read_text(encoding="utf-8").replace(
                    "        (out / 'kacha-setup-0.1.0-amd64.exe').write_bytes(b'installer')\n",
                    "        pass\n"),
                encoding="utf-8",
            )
            result = run_build(root, env)
            self.assertNotEqual(result.returncode, 0, result.stdout)
            self.assertIn("安装器", result.stderr)
            self.assertIn("kacha-setup-0.1.0-amd64.exe", result.stderr)

    def test_debug_build_keeps_release_output_separate(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            env = make_repo(root)
            result = run_build(root, env, "--debug", "--skip-install")
            self.assertEqual(result.returncode, 0, result.stderr)
            info = json.loads((root / "build/debug/windows-amd64/build-info.json").read_text(encoding="utf-8"))
            self.assertEqual(info["profile"], "debug")
            self.assertEqual(info["exe"], "build/debug/windows-amd64/Kacha.exe")
            self.assertFalse((root / "build/windows-amd64").exists())
            calls = (root / "calls.log").read_text(encoding="utf-8")
            self.assertIn("-debug -o build/debug", calls)
            self.assertNotIn("npm ci", calls)

    def test_build_info_records_no_environment_secrets(self):
        """打包脚本只把固定的版本字段写进 build-info / 日志，不把运行环境倾倒在产物里。

        请求级 token 不参与编译；这条守在打包脚本这一层：即使环境里有 GITEA token，构建记录
        也不能出现它，也不能退化成「整个 os.environ 的转储」。
        """
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            env = make_repo(root)
            secret = "fixture-runtime-secret"
            env["FEEDBACK_GITEA_TOKEN"] = secret
            result = run_build(root, env, "--debug", "--skip-install")
            self.assertEqual(result.returncode, 0, result.stderr)
            calls = (root / "calls.log").read_text(encoding="utf-8")
            raw_info = (root / "build/debug/windows-amd64/build-info.json").read_text(encoding="utf-8")
            info = json.loads(raw_info)
            # 记录的就是这几个固定字段；多出一个「env」之类的整包转储会在这里挂掉。
            self.assertEqual(
                set(info),
                {"app", "version", "platform", "mygo", "go", "webview2", "profile",
                 "exe", "installer"},
            )
            self.assertNotIn(secret, result.stdout + result.stderr + calls + raw_info)

    def test_fails_when_exe_missing(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            env = make_repo(root)
            (root / "tools" / "go.py").write_text(
                "import sys\n"
                "if sys.argv[1:2] == ['version']:\n"
                "    print('go version go1.27.3 windows/amd64')\n"
                "elif sys.argv[1:4] == ['tool', 'mygo', 'version']:\n"
                "    print('mygo 1.0.0-beta.15')\n",
                encoding="utf-8",
            )
            result = run_build(root, env)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("Kacha.exe", result.stderr)

    def test_rejects_mismatched_mygo_cli_before_running_build(self):
        for extra_args in ((), ("--debug", "--skip-install")):
            with self.subTest(extra_args=extra_args):
                with tempfile.TemporaryDirectory() as tmp:
                    root = Path(tmp)
                    env = make_repo(root)
                    go_py = root / "tools" / "go.py"
                    go_py.write_text(
                        go_py.read_text(encoding="utf-8").replace(
                            "print('mygo 1.0.0-beta.15')",
                            "print('mygo 0.11.1')",
                        ),
                        encoding="utf-8",
                    )
                    result = run_build(root, env, *extra_args)
                    self.assertNotEqual(result.returncode, 0, result.stdout)
                    self.assertIn("0.11.1", result.stderr)
                    self.assertIn(build_desktop.MYGO_VERSION, result.stderr)
                    calls = (root / "calls.log").read_text(encoding="utf-8") if (root / "calls.log").exists() else ""
                    self.assertNotIn("tool mygo build", calls, "CLI 版本不一致时不得执行 mygo build")

    def test_rejects_unparseable_mygo_cli_before_running_build(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            env = make_repo(root)
            go_py = root / "tools" / "go.py"
            go_py.write_text(
                go_py.read_text(encoding="utf-8").replace(
                    "print('mygo 1.0.0-beta.15')",
                    "print('mygo unknown')",
                ),
                encoding="utf-8",
            )
            result = run_build(root, env)
            self.assertNotEqual(result.returncode, 0, result.stdout)
            self.assertIn("go tool mygo version", result.stderr)
            calls = (root / "calls.log").read_text(encoding="utf-8") if (root / "calls.log").exists() else ""
            self.assertNotIn("tool mygo build", calls, "CLI 版本解析失败时不得执行 mygo build")

    def test_rejects_non_exact_mygo_cli_token_before_running_build(self):
        for cli_output in (
            "mygo 1.0.0-beta.15+custom",
            "mygo 1.0.0-beta.15.",
            "mygo 1.0.0-beta.15-rc1",
            "mygo 1.0.0-beta.15 extra",
        ):
            with self.subTest(cli_output=cli_output):
                with tempfile.TemporaryDirectory() as tmp:
                    root = Path(tmp)
                    env = make_repo(root, mygo_cli_output=cli_output)
                    result = run_build(root, env, "--debug", "--skip-install")
                    self.assertNotEqual(result.returncode, 0, result.stdout)
                    calls = (root / "calls.log").read_text(encoding="utf-8") if (root / "calls.log").exists() else ""
                    self.assertNotIn("tool mygo build", calls, f"CLI 输出 {cli_output!r} 不得启动 mygo build")
                    self.assertNotIn("npm ", calls, f"CLI 输出 {cli_output!r} 不得先执行 npm ci")
                    self.assertFalse((root / "build" / "debug" / "windows-amd64" / "Kacha.exe").exists())


class RequireSigningTest(unittest.TestCase):
    """#317 AC1：--require-signing 构建前预检私钥配对，构建后强制要求更新归档与 MyGo 描述有效。"""

    @classmethod
    def setUpClass(cls):
        super().setUpClass()
        cls._verifyrelease_tmp = tempfile.TemporaryDirectory()
        cls.addClassCleanup(cls._verifyrelease_tmp.cleanup)
        cls.verifyrelease_exe = str(
            Path(cls._verifyrelease_tmp.name) / ("verifyrelease.exe" if os.name == "nt" else "verifyrelease")
        )
        subprocess.run(
            ["go", "build", "-o", cls.verifyrelease_exe, "./desktop/cmd/verifyrelease"],
            cwd=REPO_ROOT,
            check=True,
            capture_output=True,
            text=True,
        )

    def _signed_env(self, root: Path) -> dict[str, str]:
        env = make_repo(root)
        env["REAL_VERIFYRELEASE_EXE"] = self.verifyrelease_exe
        return env

    def _enable_updater_assets(self, root: Path, *, archive: str = "ok", manifest: str = "ok") -> None:
        go_py = root / "tools" / "go.py"
        lines = []
        if archive == "ok":
            lines.append("        (out / 'kacha-0.1.0-windows-amd64.tar.gz').write_bytes(b'archive')")
        elif archive == "empty":
            lines.append("        (out / 'kacha-0.1.0-windows-amd64.tar.gz').write_bytes(b'')")
        if manifest == "ok":
            lines.append(
                "        (out / 'update-windows-amd64.json').write_bytes("
                f"b'{{\"version\":\"0.1.0\",\"url\":\"https://updates.kacha.invalid/updates/kacha-0.1.0-windows-amd64.tar.gz\",\"size\":7,\"signature2\":\"{VALID_SIG2}\"}}')"
            )
        elif manifest == "empty":
            lines.append("        (out / 'update-windows-amd64.json').write_bytes(b'')")
        elif manifest == "legacy":
            lines.append(
                "        (out / 'update-windows-amd64.json').write_bytes("
                "b'{\"version\":\"0.1.0\",\"platform\":\"windows-amd64\",\"url\":\"http://lzxsvn:3000/qinyuanj/kacha-cd/releases/download/v0.1.0/kacha-setup-0.1.0-amd64.exe\",\"size\":7,\"signature\":\"old\"}')"
            )
        elif manifest == "invalid_json":
            lines.append("        (out / 'update-windows-amd64.json').write_bytes(b'{\"version\":')")
        elif manifest == "no_sig2":
            lines.append(
                "        (out / 'update-windows-amd64.json').write_bytes("
                "b'{\"version\":\"0.1.0\",\"url\":\"https://updates.kacha.invalid/updates/kacha-0.1.0-windows-amd64.tar.gz\",\"size\":7}')"
            )
        elif manifest == "short_sig2":
            lines.append(
                "        (out / 'update-windows-amd64.json').write_bytes("
                "b'{\"version\":\"0.1.0\",\"url\":\"https://updates.kacha.invalid/updates/kacha-0.1.0-windows-amd64.tar.gz\",\"size\":7,\"signature2\":\"c2ln\"}')"
            )
        elif manifest == "whitespace_sig2":
            lines.append(
                "        (out / 'update-windows-amd64.json').write_bytes("
                f"b'{{\"version\":\"0.1.0\",\"url\":\"https://updates.kacha.invalid/updates/kacha-0.1.0-windows-amd64.tar.gz\",\"size\":7,\"signature2\":\"{VALID_SIG2} \"}}')"
            )
        replacement = "\n".join(lines) + "\n" if lines else ""
        go_py.write_text(
            go_py.read_text(encoding="utf-8").replace(
                "        (out / 'kacha-setup-0.1.0-amd64.exe').write_bytes(b'installer')\n",
                "        (out / 'kacha-setup-0.1.0-amd64.exe').write_bytes(b'installer')\n" + replacement,
            ),
            encoding="utf-8",
        )

    def test_precheck_failure_stops_before_build_or_npm(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            env = make_repo(root)
            self._enable_updater_assets(root)
            env["STUB_PRECHECK_FAIL"] = "1"
            result = run_build(root, env, "--require-signing")
            self.assertNotEqual(result.returncode, 0, result.stdout)
            calls = (root / "calls.log").read_text(encoding="utf-8") if (root / "calls.log").exists() else ""
            self.assertIn("./desktop/cmd/verifyrelease -check-private-key", calls)
            self.assertNotIn("tool mygo build", calls)
            self.assertNotIn("npm ", calls)

    def test_precheck_runs_before_build_and_valid_bundle_passes(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            env = self._signed_env(root)
            self._enable_updater_assets(root)
            result = run_build(root, env, "--require-signing", "--skip-install")
            self.assertEqual(result.returncode, 0, result.stderr)
            calls = (root / "calls.log").read_text(encoding="utf-8")
            precheck = calls.index("run ./desktop/cmd/verifyrelease -check-private-key")
            build = calls.index("tool mygo build")
            descriptor_check = calls.index("-check-descriptor")
            self.assertLess(precheck, build, "私钥预检必须发生在 mygo build 之前")
            self.assertLess(build, descriptor_check, "MyGo 描述格式检查必须发生在 mygo build 之后")

    def test_missing_empty_or_non_mygo_updater_assets_fail_after_build(self):
        for archive, manifest, expected in (
            ("missing", "ok", "kacha-0.1.0-windows-amd64.tar.gz"),
            ("empty", "ok", "kacha-0.1.0-windows-amd64.tar.gz"),
            ("ok", "missing", "update-windows-amd64.json"),
            ("ok", "empty", "update-windows-amd64.json"),
            ("ok", "legacy", "更新描述"),
            ("ok", "invalid_json", "更新描述"),
            ("ok", "no_sig2", "signature2"),
            ("ok", "short_sig2", "signature2"),
            ("ok", "whitespace_sig2", "signature2"),
        ):
            with self.subTest(archive=archive, manifest=manifest), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                env = self._signed_env(root)
                self._enable_updater_assets(root, archive=archive, manifest=manifest)
                result = run_build(root, env, "--require-signing", "--skip-install")
                self.assertNotEqual(result.returncode, 0, result.stdout)
                self.assertIn(expected, result.stderr)
                if manifest in ("legacy", "invalid_json", "no_sig2", "short_sig2", "whitespace_sig2"):
                    self.assertIn("更新描述", result.stderr)
                    self.assertIn("-check-descriptor", (root / "calls.log").read_text(encoding="utf-8"))

    def test_corrupted_private_key_rejected_by_real_precheck_before_build(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            env = self._signed_env(root)
            self._enable_updater_assets(root)
            bad_key = bytearray(os.urandom(64))
            bad_key[-1] ^= 0xFF
            env["MYGO_UPDATER_PRIVATE_KEY"] = base64.b64encode(bytes(bad_key)).decode("ascii")
            env["REAL_PRECHECK"] = "1"
            result = run_build(root, env, "--require-signing", "--skip-install")
            self.assertNotEqual(result.returncode, 0, result.stdout)
            self.assertIn("私钥预检失败", result.stderr)
            self.assertNotIn(env["MYGO_UPDATER_PRIVATE_KEY"], result.stderr)
            calls = (root / "calls.log").read_text(encoding="utf-8")
            self.assertIn("-check-private-key", calls)
            self.assertNotIn("tool mygo build", calls)
            self.assertNotIn("npm ", calls)

    def test_default_build_without_key_or_updater_outputs_still_succeeds(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            env = make_repo(root)
            env.pop("MYGO_UPDATER_PRIVATE_KEY", None)
            result = run_build(root, env, "--skip-install")
            self.assertEqual(result.returncode, 0, result.stderr)
            calls = (root / "calls.log").read_text(encoding="utf-8")
            self.assertNotIn("check-private-key", calls)

    def test_require_signing_rejects_debug_profile(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            result = run_build(root, make_repo(root), "--debug", "--require-signing")
            self.assertNotEqual(result.returncode, 0, result.stdout)
            self.assertFalse((root / "calls.log").exists())


class PrintedExeAssertionTest(unittest.TestCase):
    """打印路径断言本身：被拼成不同临时根的同一产物要放行，错误路径要能识别。"""

    def made_repo(self, tmp: str) -> Path:
        root = Path(tmp)
        (root / "build" / "windows-amd64").mkdir(parents=True)
        (root / "build" / "windows-amd64" / "Kacha.exe").write_bytes(b"exe")
        return root

    def test_accepts_differently_spelled_temp_root(self):
        # 临时根被拼成另一个用户段但指向同一产物：不按绝对路径字符串比对，应当通过。
        with tempfile.TemporaryDirectory() as tmp:
            root = self.made_repo(tmp)
            other_root = Path("C:/Users/other/AppData/Local/Temp/tmp8l75n9li")
            printed = other_root / "build" / "windows-amd64" / "Kacha.exe"
            stdout = "  √ Built Kacha 0.1.0 in 6.8s\n客户端：" + str(printed) + "\n"
            assert_prints_produced_exe(self, root, stdout)

    def test_rejects_wrong_printed_path(self):
        # 产物存在但脚本打印了错路径：断言必须失败，防止改宽后形同虚设。
        with tempfile.TemporaryDirectory() as tmp:
            root = self.made_repo(tmp)
            wrong = root / "build" / "windows-amd64" / "Wrong.exe"
            with self.assertRaises(AssertionError):
                assert_prints_produced_exe(self, root, "客户端：" + str(wrong) + "\n")


if __name__ == "__main__":
    unittest.main()
