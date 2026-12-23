"""变更判定器（#291）：公开命令行接缝 + 真实临时 Git 仓库行为证据。

只通过子进程调用 `python packaging/ci_plan.py` 观察外部契约（退出码、stdout JSON/text、GITHUB_OUTPUT 文件），
不测试私有辅助函数或内部规则排列。所有仓库都是测试临时创建的真实 Git 仓库。
"""

import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]
CI_PLAN = ROOT / "packaging" / "ci_plan.py"


def clean_env(extra: dict[str, str] | None = None) -> dict[str, str]:
    """剥掉 GIT_* 与 GITHUB_OUTPUT 等宿主环境变量，避免污染真实仓库或在 CI runner 内误写宿主文件。"""
    env = {
        key: value for key, value in os.environ.items()
        if not key.upper().startswith("GIT_")
        and key.upper() not in ("GITHUB_OUTPUT", "GITHUB_ENV", "GITHUB_STEP_SUMMARY")
    }
    env["GIT_CONFIG_NOSYSTEM"] = "1"
    env["GIT_CONFIG_GLOBAL"] = os.devnull
    if extra:
        env.update(extra)
    return env


class TempGitRepo:
    """最小真实 Git 仓库：支持提交文件、删除、重命名与分支切换。"""

    def __init__(self, base_dir: Path) -> None:
        self.root = base_dir / "repo"
        self.root.mkdir(parents=True)
        self.git("init", "-b", "main")
        self.git("config", "user.name", "ci-plan-test")
        self.git("config", "user.email", "ci-plan-test@example.invalid")
        self.git("config", "core.autocrlf", "false")
        self.git("config", "commit.gpgsign", "false")

    def git(self, *args: str, check: bool = True) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            ["git", *args], cwd=self.root, env=clean_env(), check=check,
            capture_output=True, text=True, encoding="utf-8", errors="replace",
        )

    def write(self, files: dict[str, str]) -> None:
        for relative, content in files.items():
            target = self.root / relative
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(content, encoding="utf-8")

    def commit(self, files: dict[str, str], message: str = "commit") -> str:
        self.write(files)
        self.git("add", "-A")
        self.git("commit", "--no-gpg-sign", "-m", message)
        return self.git("rev-parse", "HEAD").stdout.strip()

    def run_plan(self, *args: str, cwd: Path | None = None, env_extra: dict[str, str] | None = None) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            [sys.executable, str(CI_PLAN), *args],
            cwd=str(cwd or self.root), env=clean_env(env_extra),
            capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=30,
        )

    def plan_json(self, *args: str) -> dict:
        run = self.run_plan(*args, "--format", "json")
        assert run.returncode == 0, f"判定器应成功退出，实际 {run.returncode}\nstderr={run.stderr}\nstdout={run.stdout}"
        return json.loads(run.stdout)


class DocsPlanTest(unittest.TestCase):
    def test_pure_documentation_change_reports_docs_mode_and_docs_task_only(self):
        """纯文档改动：mode=docs，任务组只有 docs（含 Windows 完整性与文档契约预检），不带任何代码/构建/E2E 任务。"""
        with tempfile.TemporaryDirectory() as tmp:
            repo = TempGitRepo(Path(tmp))
            base = repo.commit({
                "README.md": "# Kacha\n",
                "docs/adr/0001-base.md": "# 0001\n",
                "client/src/app.ts": "export const a = 1;\n",
            })
            repo.git("switch", "-c", "docs-change")
            head = repo.commit({
                "GLOSSARY.md": "# Glossary\n",
                "docs/research/note.md": "研究笔记\n",
                "docs/contracts/team-gateway-contract.md": "# 网关契约说明（纯 Markdown 文档）\n",
            })

            # docs/contracts/*.md 未被代码/测试读取，按 US 1 属于纯文档（与顶层 contracts/ 共享契约区分）
            plan = repo.plan_json("--base", base)
            self.assertEqual(plan["mode"], "docs")
            self.assertEqual(plan["tasks"], ["docs"])
            self.assertEqual(plan["merge_base"], base)
            self.assertEqual(plan["head_sha"], head)
            self.assertTrue(plan["reasons"], plan)

            text_run = repo.run_plan("--base", "main")
            self.assertEqual(text_run.returncode, 0, text_run.stderr)
            self.assertIn("docs", text_run.stdout)
            self.assertIn("GLOSSARY.md", text_run.stdout)
            self.assertIn("docs/research/note.md", text_run.stdout)


class TieredPlanTest(unittest.TestCase):
    def test_frontend_change_selects_frontend_build_and_e2e_plus_always_docs(self):
        """前端包修改：docs + frontend + build + e2e（US 3、4），不带 backend / packaging。"""
        with tempfile.TemporaryDirectory() as tmp:
            repo = TempGitRepo(Path(tmp))
            base = repo.commit({"client/src/core/a.ts": "export const a = 1;\n"})
            repo.git("switch", "-c", "feat")
            repo.commit({"client/src/core/a.ts": "export const a = 2;\n"})

            plan = repo.plan_json("--base", base)
            self.assertEqual(plan["mode"], "tiered")
            self.assertEqual(plan["tasks"], ["docs", "frontend", "build", "e2e"])
            self.assertIn("frontend", " ".join(plan["reasons"]))

    def test_frontend_e2e_and_html_entries_are_frontend_package(self):
        """e2e 规格与入口 HTML 属于前端包：tsconfig 包含 e2e，改动后需 typecheck 与浏览器 E2E。"""
        with tempfile.TemporaryDirectory() as tmp:
            repo = TempGitRepo(Path(tmp))
            base = repo.commit({"client/e2e/board.spec.ts": "test('x', () => {});\n"})
            repo.git("switch", "-c", "feat")
            repo.commit({
                "client/e2e/board.spec.ts": "test('y', () => {});\n",
                "client/e2e/new-case.spec.ts": "test('z', () => {});\n",
                "client/index.html": "<html></html>\n",
            })

            plan = repo.plan_json("--base", "main")
            self.assertEqual(plan["mode"], "tiered")
            self.assertEqual(plan["tasks"], ["docs", "frontend", "build", "e2e"])

    def test_desktop_go_change_selects_backend_and_build_without_frontend_or_e2e(self):
        """纯桌面 Go 修改：docs + backend + build（含 go test ./... 与诊断包 -race），不跑前端单测和浏览器 E2E（US 5、6、7）。"""
        with tempfile.TemporaryDirectory() as tmp:
            repo = TempGitRepo(Path(tmp))
            base = repo.commit({
                "desktop/main.go": "package main\n",
                "client/src/a.ts": "export const a = 1;\n",
            })
            repo.git("switch", "-c", "go-change")
            repo.commit({
                "desktop/internal/gateway/request.go": "package gateway\n",
                "desktop/service.go": "package desktop\n",
            })

            plan = repo.plan_json("--base", base)
            self.assertEqual(plan["mode"], "tiered")
            self.assertEqual(plan["tasks"], ["docs", "backend", "build"])
            self.assertNotIn("frontend", plan["tasks"])
            self.assertNotIn("e2e", plan["tasks"])

    def test_packaging_scripts_and_tests_select_packaging_and_build(self):
        """打包脚本与其测试修改：docs + packaging + build（完整打包单测含发布/签名/版本/安装器契约）。"""
        with tempfile.TemporaryDirectory() as tmp:
            repo = TempGitRepo(Path(tmp))
            base = repo.commit({"packaging/publish_release.py": "X = 1\n"})
            repo.git("switch", "-c", "pkg-change")
            repo.commit({
                "packaging/publish_release.py": "X = 2\n",
                "packaging/tests/test_publish_release.py": "def test_x(): pass\n",
                "packaging/build_desktop.py": "Y = 1\n",
            })

            plan = repo.plan_json("--base", base)
            self.assertEqual(plan["mode"], "tiered")
            self.assertEqual(plan["tasks"], ["docs", "packaging", "build"])

    def test_mixed_change_takes_union_without_duplicate_task_groups(self):
        """混合改动取任务并集（US 10、11）：同一任务组（如 build）只出现一次，顺序稳定。"""
        with tempfile.TemporaryDirectory() as tmp:
            repo = TempGitRepo(Path(tmp))
            base = repo.commit({"client/src/a.ts": "1\n", "desktop/a.go": "package a\n", "packaging/x.py": "1\n"})
            repo.git("switch", "-c", "mixed")
            repo.commit({
                "client/src/a.ts": "2\n",
                "desktop/a.go": "package a // 2\n",
                "packaging/x.py": "2\n",
            })

            plan = repo.plan_json("--base", base)
            self.assertEqual(plan["mode"], "tiered")
            self.assertEqual(plan["tasks"], ["docs", "frontend", "backend", "packaging", "build", "e2e"])
            self.assertEqual(len(plan["tasks"]), len(set(plan["tasks"])))

            # 前端 + 打包（不含 Go）→ build 只出现一次，backend 不混入
            repo.git("switch", "-c", "mixed-2", base)
            repo.commit({"client/src/b.ts": "1\n", "packaging/y.py": "1\n"})
            two = repo.plan_json("--base", base)
            self.assertEqual(two["mode"], "tiered")
            self.assertEqual(two["tasks"], ["docs", "frontend", "packaging", "build", "e2e"])

    def test_diff_uses_merge_base_not_target_branch_tip(self):
        """基线分支在分叉后前进了无关 Go 改动：判定只看 merge-base..head，不把目标分支自己的新提交算进 PR。"""
        with tempfile.TemporaryDirectory() as tmp:
            repo = TempGitRepo(Path(tmp))
            fork = repo.commit({
                "client/src/a.ts": "export const a = 1;\n",
                "desktop/unrelated.go": "package desktop\n",
            })
            repo.git("switch", "-c", "feature")
            repo.commit({"client/src/feature.ts": "export const f = 1;\n"})
            repo.git("switch", "main")
            tip = repo.commit({"desktop/unrelated.go": "package desktop // main moved\n"})
            self.assertNotEqual(tip, fork)

            plan = repo.plan_json("--base", "main", "--head", "feature")
            self.assertEqual(plan["merge_base"], fork)
            self.assertEqual(plan["base_sha"], tip)
            self.assertEqual(plan["mode"], "tiered")
            self.assertEqual(plan["tasks"], ["docs", "frontend", "build", "e2e"])
            changed_paths = sorted({entry["path"] for entry in plan["entries"]})
            self.assertEqual(changed_paths, ["client/src/feature.ts"])


ALL_TASKS = ["docs", "frontend", "backend", "packaging", "build", "e2e"]


class FullFallbackTest(unittest.TestCase):
    def _assert_paths_full(self, repo: TempGitRepo, base: str, paths: list[str]) -> None:
        repo.git("switch", "-C", "probe", base)
        for index, path in enumerate(paths):
            with self.subTest(path=path):
                repo.git("switch", "-C", f"case-{index}", base)
                repo.commit({path: f"content {index}\n"}, message=f"touch {path}")
                plan = repo.plan_json("--base", base)
                self.assertEqual(plan["mode"], "full", f"{path} 应回退全量，得到 {plan}")
                self.assertEqual(plan["tasks"], ALL_TASKS, path)
                self.assertTrue(any(path in r for r in plan["reasons"]), f"原因里应点名 {path}：{plan['reasons']}")

    def test_shared_contracts_release_docs_and_product_configs_force_full(self):
        """US 12：共享契约、发布文档、产品构建配置、质量配置、依赖清单自动回退全量。"""
        full_paths = [
            # 共享契约与跨语言测试夹具
            "contracts/board-policy.json",
            "contracts/redaction-samples.json",
            "contracts/fixtures/2026-09-17-team-gateway-seedream/pro-t2i.json",
            "contracts/smoke/board-pack/千问测试.ugcpack",
            "client/fixtures/packs/v0.3.2-flash-layers.ugcpack",
            # 反馈/脱敏跨语言契约同步文件（packaging/tests/test_feedback_contract_sync.py 跨语言断言读取）
            "client/src/core/feedback.ts",
            "desktop/internal/feedbackservice/feedbackservice.go",
            "client/src/ui/redaction.parity.test.ts",
            "desktop/internal/redaction/parity_test.go",
            # 发布文档
            "docs/release/changelog.md",
            "docs/release/changelog-sources.md",
            "docs/release/ACCEPTANCE-179-RUNBOOK.md",
            # 产品构建与安装器/资源配置
            "mygo.config.ts",
            "installer/installer.nsh",
            "resources/icon.ico",
            "resources/icon.png",
            # 质量配置与架构策略
            "uml-quality.json",
            "client/knip.config.ts",
            "examples/kacha.policy.edn",
            # 依赖清单与模块声明
            "go.mod",
            "go.sum",
            "client/package.json",
            "client/package-lock.json",
        ]
        with tempfile.TemporaryDirectory() as tmp:
            repo = TempGitRepo(Path(tmp))
            base = repo.commit({"README.md": "# base\n"})
            self._assert_paths_full(repo, base, full_paths)

    def test_ci_and_verifier_and_classifier_self_changes_force_full(self):
        """US 13：CI、质量门禁、验证器与变更判定器自身修改自动回退全量（但普通打包测试仍走打包分档）。"""
        full_paths = [
            ".github/workflows/pr-verification.yml",
            ".github/workflows/cache-warm.yml",
            ".github/actions/local/action.yml",
            ".githooks/pre-push",
            "packaging/verify.py",
            "packaging/tests/test_verify.py",
            "packaging/quality.py",
            "packaging/tests/test_quality.py",
            "packaging/ci_plan.py",
            "packaging/tests/test_ci_plan.py",
            ".gitattributes",
            ".gitignore",
            "client/.gitignore",
            "client/tsconfig.json",
            "client/vite.config.ts",
            "client/playwright.config.ts",
            "client/playwright.beige.config.ts",
            "tools/signrelease/main.go",
            "tools/signrelease/main_test.go",
        ]
        with tempfile.TemporaryDirectory() as tmp:
            repo = TempGitRepo(Path(tmp))
            base = repo.commit({"README.md": "# base\n"})
            self._assert_paths_full(repo, base, full_paths)

            # 反例护栏：非验证器自身的普通打包测试、release_gate.py、publish_release.py 不应被误伤为全量。
            repo.git("switch", "-C", "ordinary-packaging", base)
            repo.commit({
                "packaging/tests/test_release_gate.py": "# t\n",
                "packaging/release_gate.py": "# gate\n",
                "packaging/build_desktop.py": "# build\n",
            })
            plan = repo.plan_json("--base", base)
            self.assertEqual(plan["mode"], "tiered")
            self.assertEqual(plan["tasks"], ["docs", "packaging", "build"])

    def test_unknown_paths_and_new_file_types_force_full(self):
        """US 14：未识别路径与已知目录里的新增文件类型回退全量，不能静默当文档或窄分档。"""
        unknown_paths = [
            "CONTEXT.md",
            "CLAUDE.md",
            "brand-new-root-file.xyz",
            "scripts/deploy.sh",
            "server/src/relay.rs",
            "desktop/internal/updateservice/publisher_key.txt",
            "packaging/helper.sh",
            "client/src/assets/logo.svg",
            "client/e2e/data/board.png",
        ]
        with tempfile.TemporaryDirectory() as tmp:
            repo = TempGitRepo(Path(tmp))
            base = repo.commit({"README.md": "# base\n"})
            self._assert_paths_full(repo, base, unknown_paths)

    def test_empty_diff_and_unknown_override_tiered_union(self):
        """US 14：空 diff 回退全量；混合改动里只要有全量规则/未知路径命中，整份计划就是全量。"""
        with tempfile.TemporaryDirectory() as tmp:
            repo = TempGitRepo(Path(tmp))
            base = repo.commit({
                "README.md": "# base\n",
                "client/src/a.ts": "1\n",
            })
            repo.git("switch", "-c", "empty-branch")
            # 空 diff：与 main 无文件差异
            empty_plan = repo.plan_json("--base", "main")
            self.assertEqual(empty_plan["mode"], "full")
            self.assertEqual(empty_plan["tasks"], ALL_TASKS)
            self.assertTrue(any("空 diff" in r for r in empty_plan["reasons"]), empty_plan["reasons"])

            # 前端 + 文档 + 共享契约 → 并集会被共享契约提升为 full
            repo.commit({
                "client/src/a.ts": "2\n",
                "docs/adr/0031-new.md": "# new\n",
                "contracts/board-policy.json": "{}\n",
            })
            mixed = repo.plan_json("--base", base)
            self.assertEqual(mixed["mode"], "full")
            self.assertEqual(mixed["tasks"], ALL_TASKS)
            joined = " ".join(mixed["reasons"])
            self.assertIn("contracts/board-policy.json", joined)
            self.assertIn("client/src/a.ts", joined)


class DeletionRenameAndEncodingTest(unittest.TestCase):
    def test_deleted_paths_participate_in_classification(self):
        """US 15：删除文件参与分类（不能按现存文件过滤）——删除 Go 文件走 backend，删除共享契约仍回退全量。"""
        with tempfile.TemporaryDirectory() as tmp:
            repo = TempGitRepo(Path(tmp))
            base = repo.commit({
                "desktop/internal/a.go": "package a\n",
                "client/src/a.ts": "export const a = 1;\n",
                "contracts/policy.json": "{}\n",
            })
            repo.git("switch", "-c", "del-go")
            repo.git("rm", "desktop/internal/a.go")
            repo.git("commit", "--no-gpg-sign", "-m", "delete go")
            go_plan = repo.plan_json("--base", base)
            self.assertEqual(go_plan["mode"], "tiered")
            self.assertEqual(go_plan["tasks"], ["docs", "backend", "build"])
            self.assertTrue(any(e["path"] == "desktop/internal/a.go" and e["status"].startswith("D")
                                for e in go_plan["entries"]), go_plan["entries"])

            # 纯前端文件删除（文件已不在磁盘）同样要选中前端任务
            repo.git("switch", "-c", "del-ts", base)
            repo.git("rm", "client/src/a.ts")
            repo.git("commit", "--no-gpg-sign", "-m", "delete ts")
            ts_plan = repo.plan_json("--base", base)
            self.assertEqual(ts_plan["mode"], "tiered")
            self.assertEqual(ts_plan["tasks"], ["docs", "frontend", "build", "e2e"])

            # 删除共享契约文件不能被当成「空 diff 之外的轻量改动」而漏掉
            repo.git("switch", "-c", "del-contract", base)
            repo.git("rm", "contracts/policy.json")
            repo.git("commit", "--no-gpg-sign", "-m", "delete contract")
            c_plan = repo.plan_json("--base", base)
            self.assertEqual(c_plan["mode"], "full")
            self.assertEqual(c_plan["tasks"], ALL_TASKS)
            self.assertTrue(any(e["path"] == "contracts/policy.json" and e["status"].startswith("D")
                                for e in c_plan["entries"]), c_plan["entries"])

    def test_rename_classifies_both_old_and_new_paths(self):
        """US 15：重命名同时分类旧路径和新路径（R 状态，不是简单拆成无关两条）。"""
        body = "\n".join(f"line {i}" for i in range(40)) + "\n"
        with tempfile.TemporaryDirectory() as tmp:
            repo = TempGitRepo(Path(tmp))
            base = repo.commit({
                "desktop/old_name.go": "package old\n" + body,
                "CONTEXT.md": body,
                "docs/note.md": body,
            })

            # 同类重命名：旧新路径都是 Go → 分档 backend
            repo.git("switch", "-c", "rename-same")
            repo.git("mv", "desktop/old_name.go", "desktop/new_name.go")
            repo.git("commit", "--no-gpg-sign", "-m", "rename go")
            same = repo.plan_json("--base", base)
            self.assertEqual(same["mode"], "tiered")
            self.assertEqual(same["tasks"], ["docs", "backend", "build"])
            rename_entries = [e for e in same["entries"] if e["status"].startswith("R")]
            self.assertTrue(rename_entries, f"git 必须报告真实重命名状态 R：{same['entries']}")
            seen = {e["path"]: e for e in same["entries"]}
            self.assertEqual(set(seen), {"desktop/old_name.go", "desktop/new_name.go"})
            self.assertEqual(seen["desktop/old_name.go"]["path_role"], "old")
            self.assertEqual(seen["desktop/old_name.go"]["other_path"], "desktop/new_name.go")
            self.assertEqual(seen["desktop/new_name.go"]["path_role"], "new")
            self.assertEqual(seen["desktop/new_name.go"]["other_path"], "desktop/old_name.go")

            # 旧路径未知 → 即便新路径是文档，整份计划也必须回退全量（#117 真实 PR 形态）
            repo.git("switch", "-c", "rename-ctx", base)
            repo.git("mv", "CONTEXT.md", "GLOSSARY.md")
            repo.git("commit", "--no-gpg-sign", "-m", "rename CONTEXT to GLOSSARY")
            ctx = repo.plan_json("--base", base)
            self.assertEqual(ctx["mode"], "full")
            self.assertEqual(ctx["tasks"], ALL_TASKS)
            seen_ctx = {e["path"] for e in ctx["entries"]}
            self.assertIn("CONTEXT.md", seen_ctx)
            self.assertIn("GLOSSARY.md", seen_ctx)

            # 跨类重命名：文档 → Go，两类任务都要进入并集
            repo.git("switch", "-c", "rename-cross", base)
            (repo.root / "desktop" / "from_doc.go").write_text("package old\n" + body, encoding="utf-8")
            repo.git("rm", "docs/note.md")
            repo.git("add", "desktop/from_doc.go")
            repo.git("commit", "--no-gpg-sign", "-m", "move doc to go")
            cross = repo.plan_json("--base", base)
            self.assertTrue(any(e["status"].startswith("R") for e in cross["entries"]), cross["entries"])
            self.assertEqual(cross["mode"], "tiered")
            self.assertIn("backend", cross["tasks"])
            self.assertIn("docs", cross["tasks"])

    def test_paths_with_spaces_and_non_ascii_are_parsed_correctly(self):
        """US 16：含空格与非 ASCII 字符的路径不被引号转义、截断或漏判。"""
        with tempfile.TemporaryDirectory() as tmp:
            repo = TempGitRepo(Path(tmp))
            base = repo.commit({"README.md": "# base\n"})
            repo.git("switch", "-c", "utf8-go")
            go_path = "desktop/internal/反馈 服务/service file.go"
            repo.commit({go_path: "package svc\n"})
            go_plan = repo.plan_json("--base", base)
            self.assertEqual(go_plan["mode"], "tiered")
            self.assertEqual(go_plan["tasks"], ["docs", "backend", "build"])
            self.assertTrue(any(go_path in r for r in go_plan["reasons"]), go_plan["reasons"])

            repo.git("switch", "-c", "utf8-doc", base)
            doc_path = "docs/设计 文档/说明 文档.md"
            repo.commit({doc_path: "# 说明\n"})
            doc_plan = repo.plan_json("--base", base)
            self.assertEqual(doc_plan["mode"], "docs")
            self.assertEqual(doc_plan["tasks"], ["docs"])
            self.assertTrue(any(doc_path in r for r in doc_plan["reasons"]), doc_plan["reasons"])

            repo.git("switch", "-c", "utf8-contract", base)
            contract_path = "contracts/样本 数据/夹具 1.json"
            repo.commit({contract_path: "{}\n"})
            c_plan = repo.plan_json("--base", base)
            self.assertEqual(c_plan["mode"], "full")
            self.assertTrue(any(contract_path in r for r in c_plan["reasons"]), c_plan["reasons"])

    def test_mode_values_and_tiered_full_union_semantics(self):
        """模式只有 docs / tiered / full 三种：没有全量规则命中但并集恰好覆盖六组时，仍是 tiered（分档），不是全量回退。"""
        with tempfile.TemporaryDirectory() as tmp:
            repo = TempGitRepo(Path(tmp))
            base = repo.commit({"README.md": "base\n"})
            repo.git("switch", "-c", "all-tiers")
            repo.commit({
                "client/src/a.ts": "export const a = 1;\n",
                "desktop/b.go": "package b\n",
                "packaging/c.py": "C = 1\n",
            })
            plan = repo.plan_json("--base", base)
            self.assertIn(plan["mode"], {"docs", "tiered", "full"})
            self.assertEqual(plan["mode"], "tiered")
            self.assertEqual(plan["tasks"], ALL_TASKS)


sys.path.insert(0, str(ROOT / "packaging"))
import ci_plan  # noqa: E402
import verify  # noqa: E402


class ErrorPathTest(unittest.TestCase):
    """US 17：基线缺失、历史不完整、无共同祖先或 Git 失败必须非零退出，不能产出计划或静默成功。"""

    def _assert_fails_cleanly(self, run: subprocess.CompletedProcess[str]) -> None:
        self.assertNotEqual(run.returncode, 0, f"应非零退出\nstdout={run.stdout}\nstderr={run.stderr}")
        self.assertEqual(run.stdout.strip(), "", f"失败时不应在 stdout 输出计划 JSON：{run.stdout[:200]}")
        self.assertTrue(run.stderr.strip(), "失败必须在 stderr 说明原因")

    def test_missing_base_or_head_ref_fails(self):
        with tempfile.TemporaryDirectory() as tmp:
            repo = TempGitRepo(Path(tmp))
            repo.commit({"README.md": "# base\n"})
            repo.git("switch", "-c", "work")
            repo.commit({"client/src/a.ts": "1\n"})

            for base in ("origin/does-not-exist", "0000000000000000000000000000000000000000", "-bad-option", "a b"):
                with self.subTest(base=base):
                    self._assert_fails_cleanly(repo.run_plan("--base", base, "--format", "json"))
            for head in ("does-not-exist-branch", "-bad-head"):
                with self.subTest(head=head):
                    self._assert_fails_cleanly(repo.run_plan("--base", "main", "--head", head, "--format", "json"))

            # mode=full 也不能掩盖缺失基线
            self._assert_fails_cleanly(
                repo.run_plan("--base", "origin/missing", "--mode", "full", "--format", "json")
            )

    def test_unrelated_histories_without_common_ancestor_fail(self):
        with tempfile.TemporaryDirectory() as tmp:
            repo = TempGitRepo(Path(tmp))
            repo.commit({"README.md": "main\n"})
            repo.git("switch", "--orphan", "island")
            repo.commit({"README.md": "unrelated root\n"})
            parents = repo.git("rev-list", "--parents", "-n", "1", "HEAD").stdout.split()
            self.assertEqual(len(parents), 1, "island 必须是没有父提交的真实根提交")
            run = repo.run_plan("--base", "main", "--head", "island", "--format", "json")
            self._assert_fails_cleanly(run)
            self.assertTrue("merge-base" in run.stderr or "共同祖先" in run.stderr or "Git" in run.stderr, run.stderr)

    def test_shallow_repository_with_incomplete_history_fails(self):
        """真实浅克隆（--depth 1）：即便 base 引用可解析，也不能在不完整历史上算 merge-base。"""
        with tempfile.TemporaryDirectory() as tmp:
            repo = TempGitRepo(Path(tmp))
            first = repo.commit({"README.md": "1\n"})
            repo.commit({"README.md": "2\n"})
            # depth=1：base 提交不在浅克隆里
            shallow_dir = Path(tmp) / "shallow-1"
            repo.git("clone", "--depth", "1", "--no-local", f"file:///{repo.root.as_posix()}", str(shallow_dir))
            # depth=2：base 与 head 都在浅克隆里，但历史仍有 graft 截断边界
            shallow2_dir = Path(tmp) / "shallow-2"
            repo.git("clone", "--depth", "2", "--no-local", f"file:///{repo.root.as_posix()}", str(shallow2_dir))
            prev = repo.git("rev-parse", "HEAD~1").stdout.strip()
            self.assertEqual(prev, first)

            for repo_dir, base_ref in ((shallow_dir, first), (shallow2_dir, prev)):
                with self.subTest(repo=repo_dir.name):
                    is_shallow = subprocess.run(
                        ["git", "rev-parse", "--is-shallow-repository"], cwd=repo_dir, env=clean_env(),
                        check=True, capture_output=True, text=True,
                    ).stdout.strip()
                    self.assertEqual(is_shallow, "true")
                    run = subprocess.run(
                        [sys.executable, str(CI_PLAN), "--base", base_ref, "--head", "HEAD", "--format", "json"],
                        cwd=repo_dir, env=clean_env(), capture_output=True, text=True,
                        encoding="utf-8", errors="replace", timeout=30,
                    )
                    self._assert_fails_cleanly(run)
                    self.assertIn("浅克隆", run.stderr)
                    self.assertIn("历史", run.stderr)

    def test_non_git_directory_missing_repo_or_git_failure_fails_and_writes_no_outputs(self):
        with tempfile.TemporaryDirectory() as tmp:
            plain = Path(tmp) / "not-a-git-repo"
            plain.mkdir()
            run = subprocess.run(
                [sys.executable, str(CI_PLAN), "--base", "main", "--repo", str(plain), "--format", "json"],
                capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=30,
            )
            self._assert_fails_cleanly(run)

            # --repo 指向不存在的目录
            run_missing_dir = subprocess.run(
                [sys.executable, str(CI_PLAN), "--base", "main", "--repo", str(Path(tmp) / "nope"), "--format", "json"],
                capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=30,
            )
            self._assert_fails_cleanly(run_missing_dir)

            # PATH 里没有 git：Git 无法启动也是明确失败
            empty_bin = Path(tmp) / "empty-bin"
            empty_bin.mkdir()
            repo = TempGitRepo(Path(tmp) / "real")
            repo.commit({"README.md": "1\n"})
            out_file = Path(tmp) / "github-output.txt"
            out_file.write_text("existing=1\n", encoding="utf-8")
            run_no_git = repo.run_plan(
                "--base", "main", "--github-output", cwd=repo.root,
                env_extra={"PATH": str(empty_bin), "GITHUB_OUTPUT": str(out_file)},
            )
            self.assertNotEqual(run_no_git.returncode, 0)
            self.assertIn("Git", run_no_git.stderr)
            self.assertEqual(out_file.read_text(encoding="utf-8"), "existing=1\n", "失败时不得写入任何计划输出")

            # 请求写 GITHUB_OUTPUT 但环境变量缺失同样报错，不静默丢弃
            run_no_env = repo.run_plan("--base", "main", "--github-output")
            self.assertNotEqual(run_no_env.returncode, 0)


class ModeAndOutputsTest(unittest.TestCase):
    def test_mode_full_forces_full_plan_for_docs_and_go_but_keeps_auto_separate(self):
        """手工 mode=full 强制全量；mode=auto 由路径决定（兼容二阶段 workflow_dispatch mode=auto/full）。"""
        with tempfile.TemporaryDirectory() as tmp:
            repo = TempGitRepo(Path(tmp))
            base = repo.commit({"README.md": "1\n", "desktop/a.go": "package a\n"})
            repo.git("switch", "-c", "docs-only")
            repo.commit({"README.md": "2\n"})

            auto_plan = repo.plan_json("--base", base, "--mode", "auto")
            self.assertEqual(auto_plan["mode"], "docs")
            self.assertEqual(auto_plan["requested_mode"], "auto")

            full_plan = repo.plan_json("--base", base, "--mode", "full")
            self.assertEqual(full_plan["mode"], "full")
            self.assertEqual(full_plan["requested_mode"], "full")
            self.assertEqual(full_plan["tasks"], ALL_TASKS)
            self.assertTrue(any("mode=full" in r or "强制全量" in r for r in full_plan["reasons"]), full_plan["reasons"])

    def test_github_output_contains_structured_plan_and_per_task_flags_and_appends(self):
        """向 workflow 提供结构化输出：mode、tasks、merge_base 与六个 task_* 布尔量，以追加方式写且不包含裸路径换行。"""
        with tempfile.TemporaryDirectory() as tmp:
            repo = TempGitRepo(Path(tmp))
            base = repo.commit({"README.md": "1\n"})
            repo.git("switch", "-c", "go-only")
            repo.commit({"desktop/a.go": "package a\n"})

            out_file = Path(tmp) / "github_output.txt"
            out_file.write_text("prior=keep\n", encoding="utf-8")
            run = repo.run_plan("--base", base, "--github-output", env_extra={"GITHUB_OUTPUT": str(out_file)})
            self.assertEqual(run.returncode, 0, run.stderr)

            lines = out_file.read_text(encoding="utf-8").splitlines()
            self.assertEqual(lines[0], "prior=keep")
            kv = dict(line.split("=", 1) for line in lines[1:] if line)
            self.assertEqual(kv["mode"], "tiered")
            self.assertEqual(kv["tasks"], "docs,backend,build")
            self.assertEqual(kv["merge_base"], base)
            self.assertEqual(kv["task_docs"], "true")
            self.assertEqual(kv["task_frontend"], "false")
            self.assertEqual(kv["task_backend"], "true")
            self.assertEqual(kv["task_packaging"], "false")
            self.assertEqual(kv["task_build"], "true")
            self.assertEqual(kv["task_e2e"], "false")
            for key in ("tasks", "mode"):
                self.assertNotIn("\n", kv[key])

    def test_commands_for_tasks_reuses_verify_constants_without_duplicates_or_mutate(self):
        """任务组 → 命令的唯一映射复用 verify.py 常量：不重复、质量门禁紧跟覆盖率单测、永不带 --mutate。"""
        self.assertEqual(ci_plan.commands_for_tasks(["docs"]), [])
        backend = ci_plan.commands_for_tasks(["docs", "backend"])
        self.assertEqual(backend, [verify.GO_TEST, verify.RACE])

        mixed = ci_plan.commands_for_tasks(["backend", "docs", "build", "backend"])
        self.assertEqual(mixed, [verify.GO_TEST, verify.RACE, verify.DEBUG_BUILD], "同组命令去重并保持稳定顺序")

        frontend = ci_plan.commands_for_tasks(["frontend"], base="origin/pr-base")
        self.assertEqual(frontend[0], verify.TYPECHECK)
        self.assertEqual(frontend[1], verify.LINT_DEAD)
        self.assertEqual(frontend[2], verify.CLIENT_TEST)
        self.assertEqual(frontend[3], [*verify.QUALITY, "--base", "origin/pr-base"])
        self.assertLess(frontend.index(verify.CLIENT_TEST), len(frontend) - 1)  # QUALITY 在 CLIENT_TEST 之后

        for groups in ([], list(ci_plan.TASK_ORDER)):
            for cmd in ci_plan.commands_for_tasks(groups):
                self.assertNotIn("--mutate", cmd)

        # 未知任务组名直接报错，不静默忽略拼写错误
        with self.assertRaises(ValueError):
            ci_plan.commands_for_tasks(["not-a-task"])

    def test_newline_in_filename_cannot_inject_github_outputs_or_extra_log_lines(self):
        """防御：含换行的怪异文件名（纯 git 对象构造，不落 NTFS 磁盘）不会注入 GITHUB_OUTPUT 或伪造 :: 日志命令。"""
        with tempfile.TemporaryDirectory() as tmp:
            repo = TempGitRepo(Path(tmp))
            base = repo.commit({"README.md": "1\n"})
            # Windows NTFS 不允许文件名含换行，但 git tree 允许；用 mktree -z + commit-tree 直接构造真实提交树，
            # 判定器只读 git 对象（diff merge_base..head_sha），不读工作区文件。
            blob = subprocess.run(
                ["git", "hash-object", "-w", "--stdin"], cwd=repo.root, env=clean_env(),
                input=b"package x\n", capture_output=True, check=True,
            ).stdout.decode("ascii").strip()
            leaf_input = f"100644 blob {blob}\tevil\n::notice::fake.go\0".encode("utf-8")
            leaf_tree = subprocess.run(
                ["git", "mktree", "-z"], cwd=repo.root, env=clean_env(),
                input=leaf_input, capture_output=True, check=True,
            ).stdout.decode("ascii").strip()
            root_input = f"040000 tree {leaf_tree}\tdesktop\0".encode("utf-8")
            tree = subprocess.run(
                ["git", "mktree", "-z"], cwd=repo.root, env=clean_env(),
                input=root_input, capture_output=True, check=True,
            ).stdout.decode("ascii").strip()
            head = subprocess.run(
                ["git", "commit-tree", tree, "-p", base, "-m", "weird filename"],
                cwd=repo.root, env=clean_env(), capture_output=True, check=True,
            ).stdout.decode("ascii").strip()

            out_file = Path(tmp) / "gh_out.txt"
            out_file.write_text("", encoding="utf-8")
            run_json = repo.run_plan(
                "--base", base, "--head", head, "--github-output", "--format", "json",
                env_extra={"GITHUB_OUTPUT": str(out_file)},
            )
            self.assertEqual(run_json.returncode, 0, run_json.stderr)
            plan = json.loads(run_json.stdout)
            self.assertEqual(plan["mode"], "tiered")
            kv_lines = out_file.read_text(encoding="utf-8").splitlines()
            self.assertTrue(all("=" in line for line in kv_lines), kv_lines)
            self.assertFalse(any("notice" in line for line in kv_lines), kv_lines)

            run_text = repo.run_plan("--base", base, "--head", head)
            self.assertEqual(run_text.returncode, 0)
            lines = run_text.stdout.splitlines()
            self.assertFalse(any(line.startswith("::") for line in lines), run_text.stdout)

    def test_importing_ci_plan_does_not_eagerly_import_verify(self):
        """ci_plan 顶层不导入 verify（verify 只在 commands_for_tasks 内延迟导入），二阶段 verify 可安全复用它。"""
        code = (
            "import sys; sys.path.insert(0, sys.argv[1]); "
            "import ci_plan; "
            "assert 'verify' not in sys.modules, 'ci_plan 不应在顶层 eager import verify'"
        )
        run = subprocess.run(
            [sys.executable, "-c", code, str(ROOT / "packaging")],
            capture_output=True, text=True, encoding="utf-8", timeout=30,
        )
        self.assertEqual(run.returncode, 0, run.stderr)


class RawModeAndTypeChangeTest(unittest.TestCase):
    """用真实 git index/tree 对象（mode 100644/100755/120000/160000）验证 T 状态与非普通文件回退全量。

    Windows 无开发者模式时普通用户无法创建 symlink，这里用 `git update-index --cacheinfo` 写入真实 git 对象模式，
    提交真实 commit 后通过公开 CLI 在 merge_base..head 上触发真实的 T / A / M（160000）diff。
    """

    def _commit_with_index_entries(
        self, repo: TempGitRepo, files: dict[str, str], entries: dict[str, tuple[str, str]], message: str
    ) -> str:
        repo.write(files)
        if files:
            repo.git("add", "--", *files.keys())
        for path, (mode, obj_sha) in entries.items():
            repo.git("update-index", "--add", "--cacheinfo", f"{mode},{obj_sha},{path}")
        repo.git("commit", "--no-gpg-sign", "-m", message)
        return repo.git("rev-parse", "HEAD").stdout.strip()

    def _assert_raw_full(self, plan: dict, path: str, status_prefix: str) -> None:
        self.assertEqual(plan["mode"], "full", f"{path} ({status_prefix}) 应回退全量：{plan}")
        self.assertEqual(plan["tasks"], ALL_TASKS)
        matched = [e for e in plan["entries"] if e["path"] == path and e["status"].startswith(status_prefix)]
        self.assertTrue(matched, f"期望 {path} 的 {status_prefix} 条目，实际：{plan['entries']}")
        entry = matched[0]
        self.assertTrue(
            any(word in entry["reason"] for word in ("类型变化", "非普通文件", "符号链接", "子模块")),
            entry["reason"],
        )

    def test_new_symlink_120000_in_docs_or_src_forces_full(self):
        with tempfile.TemporaryDirectory() as tmp:
            repo = TempGitRepo(Path(tmp))
            base = repo.commit({"README.md": "# base\n"})
            target_blob = subprocess.run(
                ["git", "hash-object", "-w", "--stdin"], cwd=repo.root, env=clean_env(),
                input=b"../../outside-target", capture_output=True, check=True,
            ).stdout.decode("ascii").strip()

            head = self._commit_with_index_entries(
                repo, {}, {"docs/guide-link.md": ("120000", target_blob)}, "add symlink in docs"
            )
            self._assert_raw_full(repo.plan_json("--base", base, "--head", head), "docs/guide-link.md", "A")

            head2 = self._commit_with_index_entries(
                repo, {}, {"client/src/link.ts": ("120000", target_blob)}, "add symlink in client/src"
            )
            self._assert_raw_full(repo.plan_json("--base", base, "--head", head2), "client/src/link.ts", "A")

    def test_regular_to_symlink_and_symlink_to_regular_T_force_full(self):
        with tempfile.TemporaryDirectory() as tmp:
            repo = TempGitRepo(Path(tmp))
            target_blob = subprocess.run(
                ["git", "hash-object", "-w", "--stdin"], cwd=repo.root, env=clean_env(),
                input=b"target.ts", capture_output=True, check=True,
            ).stdout.decode("ascii").strip()
            base = self._commit_with_index_entries(
                repo, {"client/src/a.ts": "export const a = 1;\n"},
                {"client/src/from_link.ts": ("120000", target_blob)}, "base with regular and symlink",
            )
            # regular 100644 -> symlink 120000：真实 T 状态
            head_a = self._commit_with_index_entries(
                repo, {}, {"client/src/a.ts": ("120000", target_blob)}, "regular to symlink"
            )
            self._assert_raw_full(repo.plan_json("--base", base, "--head", head_a), "client/src/a.ts", "T")

            # symlink 120000 -> regular 100644：也是 T，旧侧 mode 非普通文件同样回退全量
            # （Windows core.symlinks=false 下 git add 保留 120000，故用 update-index 显式写入 100644 blob）
            reg_blob = subprocess.run(
                ["git", "hash-object", "-w", "--stdin"], cwd=repo.root, env=clean_env(),
                input=b"export const ok = 1;\n", capture_output=True, check=True,
            ).stdout.decode("ascii").strip()
            repo.git("switch", "-f", "-c", "symlink-to-regular", base)
            head_b = self._commit_with_index_entries(
                repo, {}, {"client/src/from_link.ts": ("100644", reg_blob)}, "symlink to regular"
            )
            self._assert_raw_full(repo.plan_json("--base", base, "--head", head_b), "client/src/from_link.ts", "T")

    def test_gitlink_160000_add_modify_and_T_force_full(self):
        with tempfile.TemporaryDirectory() as tmp:
            repo = TempGitRepo(Path(tmp))
            base = repo.commit({"README.md": "# base\n"})
            other_commit = repo.commit({"README.md": "# other\n"})
            repo.git("switch", "main")
            # 在 README 之上新建提交分支（不影响 base）
            repo.git("switch", "-c", "gitlink-probe", base)
            head_a = self._commit_with_index_entries(
                repo, {}, {"vendor/dep": ("160000", base)}, "add submodule gitlink"
            )
            self._assert_raw_full(repo.plan_json("--base", base, "--head", head_a), "vendor/dep", "A")

            # gitlink 160000 -> gitlink 160000 指针移动：status 是 M（不是 T），同样非普通文件 -> full
            head_m = self._commit_with_index_entries(
                repo, {}, {"vendor/dep": ("160000", other_commit)}, "bump submodule gitlink"
            )
            self._assert_raw_full(repo.plan_json("--base", head_a, "--head", head_m), "vendor/dep", "M")

            # gitlink 160000 -> regular 100644：T 状态（在 head_a 之上显式写入 100644 条目）
            repo.git("switch", "-C", "gitlink-to-reg", head_a)
            reg_blob = subprocess.run(
                ["git", "hash-object", "-w", "--stdin"], cwd=repo.root, env=clean_env(),
                input=b"package dep\n", capture_output=True, check=True,
            ).stdout.decode("ascii").strip()
            repo.git("update-index", "--cacheinfo", f"100644,{reg_blob},vendor/dep")
            repo.git("commit", "--no-gpg-sign", "-m", "gitlink to regular")
            head_t = repo.git("rev-parse", "HEAD").stdout.strip()
            self._assert_raw_full(repo.plan_json("--base", head_a, "--head", head_t), "vendor/dep", "T")

    def test_regular_chmod_100644_to_100755_is_not_treated_as_non_regular(self):
        """普通可执行位变化（100644 ↔ 100755）仍是普通 blob（M 而非 T），不误伤为全量。"""
        with tempfile.TemporaryDirectory() as tmp:
            repo = TempGitRepo(Path(tmp))
            base = repo.commit({"client/src/run.ts": "export const x = 1;\n"})
            repo.git("switch", "-c", "chmod")
            repo.git("update-index", "--chmod=+x", "client/src/run.ts")
            repo.git("commit", "--no-gpg-sign", "-m", "chmod +x")
            plan = repo.plan_json("--base", base)
            self.assertEqual(plan["mode"], "tiered", plan)
            self.assertEqual(plan["tasks"], ["docs", "frontend", "build", "e2e"])
            self.assertEqual(plan["entries"][0]["src_mode"], "100644")
            self.assertEqual(plan["entries"][0]["dst_mode"], "100755")


class RefDisambiguationTest(unittest.TestCase):
    def test_short_branch_name_resolves_to_branch_not_same_named_tag(self):
        """本地 CLI 传裸名 main 且仓库同时存在 tag main 时，分支优先于同名 tag（防 tag 劫持）。"""
        with tempfile.TemporaryDirectory() as tmp:
            repo = TempGitRepo(Path(tmp))
            base = repo.commit({"client/src/a.ts": "1\n"})
            # 构造一个树不同、commit 不同的分支，给 tag main 指向它，而 branch main 仍在 base
            repo.git("switch", "-c", "tag-point")
            tag_commit = repo.commit({"docs/hijack.md": "# hijack\n"})
            repo.git("tag", "main", tag_commit)
            repo.git("switch", "main")
            repo.git("switch", "-c", "feature")
            repo.commit({"client/src/b.ts": "2\n"})

            plan = repo.plan_json("--base", "main")
            self.assertEqual(plan["base_sha"], base)
            self.assertEqual(plan["merge_base"], base)
            self.assertEqual(plan["mode"], "tiered")
            self.assertEqual(plan["tasks"], ["docs", "frontend", "build", "e2e"])

            # 同理：origin/main 只解析 refs/remotes/origin/main，不被同名 tag origin/main 劫持；短 SHA 也可解析
            repo.git("update-ref", "refs/remotes/origin/main", base)
            repo.git("tag", "origin/main", tag_commit)
            plan_remote = repo.plan_json("--base", "origin/main")
            self.assertEqual(plan_remote["base_sha"], base)
            self.assertEqual(plan_remote["merge_base"], base)

            plan_short = repo.plan_json("--base", base[:8].upper())
            self.assertEqual(plan_short["base_sha"], base)
            self.assertEqual(plan_short["merge_base"], base)

    def test_short_sha_uses_object_prefix_not_same_named_tag(self):
        """7–39 位短 SHA 只按对象库 OID 前缀解析（rev-parse --disambiguate）：

        构造本地小写 tag 名 == 目标 commit 的 8 位短 SHA、却指向另一个 commit，验证传大写短 SHA
        仍解析到目标 commit 本身而非同名 tag 指向的 commit；完整 refs/tags/... 显式引用仍可精确指定该 tag。
        全部使用普通 git 对象与同名引用，不做任何哈希碰撞搜索。
        """
        with tempfile.TemporaryDirectory() as tmp:
            repo = TempGitRepo(Path(tmp))
            target = repo.commit({"client/src/target.ts": "export const target = 1;\n"})
            decoy = repo.commit({"docs/decoy.md": "# decoy\n"})
            prefix8 = target[:8]
            # 本地 tag 名恰好等于 target 的 8 位小写短 SHA，但指向 decoy
            repo.git("tag", prefix8, decoy)
            # 同名本地分支也叫 target[:7]（纯 7 位 hex 分支名），指向 decoy
            repo.git("branch", target[:7], decoy)

            for candidate in (prefix8, prefix8.upper(), target[:7], target[:7].upper()):
                with self.subTest(candidate=candidate):
                    plan = repo.plan_json("--base", candidate, "--head", target)
                    self.assertEqual(plan["base_sha"], target, plan)
                    self.assertEqual(plan["merge_base"], target, plan)
                    # target..target 空 diff 回退 full，与 decoy..target 完全不同
                    self.assertEqual(plan["mode"], "full")

            # 完整 refs/heads/... 与 refs/tags/... 显式引用按指定 ref 解析，不走裸 hex OID 语义
            plan_branch_ref = repo.plan_json("--base", f"refs/heads/{target[:7]}", "--head", target)
            self.assertEqual(plan_branch_ref["base_sha"], decoy)
            self.assertEqual(plan_branch_ref["merge_base"], target)
            plan_tag_ref = repo.plan_json("--base", f"refs/tags/{prefix8}", "--head", target)
            self.assertEqual(plan_tag_ref["base_sha"], decoy)

            # 40 位完整 SHA 同样不接受同名 tag 劫持（构造 tag 名 == 40 位 SHA 指向 decoy）
            repo.git("tag", target, decoy)
            plan40 = repo.plan_json("--base", target, "--head", target)
            self.assertEqual(plan40["base_sha"], target)
            self.assertEqual(plan40["head_sha"], target)

            # 前缀指向 blob（非 commit），即使存在同名 tag 指向合法 commit 也必须拒绝而非被 tag 劫持
            (repo.root / "note.bin").write_bytes(b"plain blob payload\n")
            repo.git("add", "note.bin")
            blob_sha = repo.git("hash-object", "-w", "note.bin").stdout.strip()
            blob_short = blob_sha[:8]
            repo.git("tag", blob_short, target)  # 同名 tag 指向合法 commit target
            proc = repo.run_plan("--base", blob_short, "--head", target, "--format", "json")
            self.assertNotEqual(proc.returncode, 0, f"blob 前缀不得被同名 tag 劫持成 commit：{proc.stdout}")
            self.assertEqual(proc.stdout, "")


class WorkflowBaseRefResolutionTest(unittest.TestCase):
    """真实 pwsh 执行 workflow 基线解析脚本，验证 dispatch 与 ci_plan.py 的引用优先级完全一致。"""

    def _extract_pwsh(self) -> str:
        lines = (ROOT / ".github" / "workflows" / "pr-verification.yml").read_text(encoding="utf-8").splitlines()
        in_step = False
        run_lines: list[str] = []
        collecting = False
        for line in lines:
            if line.startswith("      - name: "):
                in_step = line.strip() == "- name: Resolve and fetch explicit base ref"
                collecting = False
                continue
            if not in_step:
                continue
            if line.startswith("        run: |"):
                collecting = True
                continue
            if collecting:
                if line.startswith("          ") or line == "":
                    run_lines.append(line[10:] if line.startswith("          ") else "")
                else:
                    break
        self.assertTrue(run_lines, "未在 workflow 中找到 Resolve and fetch explicit base ref 的 run 块")
        return "\n".join(run_lines) + "\n"

    @unittest.skipIf(shutil.which("pwsh") is None, "本机没有 pwsh，workflow 脚本由云端 windows-latest 验收")
    def test_dispatch_hex_sha_takes_priority_over_remote_same_named_branch_and_tag(self):
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            origin = tmp_path / "origin.git"
            origin.mkdir()
            subprocess.run(["git", "init", "--bare", "-b", "main", str(origin)], check=True, capture_output=True, env=clean_env())

            seed = TempGitRepo(tmp_path)
            target = seed.commit({"client/src/a.ts": "export const a = 1;\n"})
            seed.git("switch", "-c", "decoy-branch")
            decoy = seed.commit({"docs/decoy.md": "# decoy\n"})
            seed.git("switch", "main")
            for refspec in ("main:refs/heads/main", f"{decoy}:refs/heads/decoy"):
                subprocess.run(["git", "push", str(origin), refspec], cwd=seed.root, check=True, capture_output=True, env=clean_env())

            # 远端同名引用：分支名 == target 的 8 位 hex，标签名 == target 的 7 位 hex，都指向 decoy
            short8 = target[:8]
            short7 = target[:7]
            subprocess.run(["git", "push", str(origin), f"{decoy}:refs/heads/{short8}"], cwd=seed.root, check=True, capture_output=True, env=clean_env())
            subprocess.run(["git", "push", str(origin), f"{decoy}:refs/tags/{short7}"], cwd=seed.root, check=True, capture_output=True, env=clean_env())

            runner = tmp_path / "runner"
            subprocess.run(
                ["git", "clone", "--no-local", "--branch", "main", str(origin), str(runner)],
                check=True, capture_output=True, env=clean_env(),
            )
            # 本地同名 tag 同样指向 decoy，确保也不会干扰
            subprocess.run(["git", "tag", short8, decoy], cwd=runner, check=True, capture_output=True, env=clean_env())

            ps1 = tmp_path / "resolve_base.ps1"
            ps1.write_text(self._extract_pwsh(), encoding="utf-8")

            def resolve_dispatch(base_ref: str) -> tuple[subprocess.CompletedProcess[str], dict[str, str]]:
                gh_env = tmp_path / f"github_env_{os.urandom(4).hex()}.txt"
                gh_env.write_text("", encoding="utf-8")
                env = clean_env({
                    "EVENT_NAME": "workflow_dispatch",
                    "PR_BASE_REF": "",
                    "DISPATCH_BASE_REF": base_ref,
                    "DISPATCH_MODE": "auto",
                    "GITHUB_ENV": str(gh_env),
                })
                proc = subprocess.run(
                    ["pwsh", "-NoProfile", "-NonInteractive", "-File", str(ps1)],
                    cwd=runner, env=env, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=30,
                )
                kv = dict(
                    item.split("=", 1) for item in gh_env.read_text(encoding="utf-8").splitlines() if "=" in item
                )
                return proc, kv

            # 1. 裸 7–40 位 hex（大小写混合）：即使远端存在同名 branch/tag、本地存在同名 tag 指向 decoy，也必须解析对象库 commit target
            for bare_hex in (short8, short8.upper(), short7, short7.upper(), target):
                with self.subTest(bare_hex=bare_hex):
                    proc, kv = resolve_dispatch(bare_hex)
                    self.assertEqual(proc.returncode, 0, proc.stderr)
                    self.assertEqual(kv.get("PLAN_BASE"), target, kv)
                    self.assertEqual(kv.get("PLAN_BASE_REF"), target, kv)
                    self.assertNotEqual(kv.get("PLAN_BASE"), decoy)

            # 2. 完整 refs/heads/... 与 refs/tags/...、origin/... 仍按显式引用解析到对应分支/tag（这里是 decoy）
            explicit_cases = [
                (f"refs/heads/{short8}", decoy, f"refs/remotes/origin/{short8}"),
                (f"origin/{short8}", decoy, f"refs/remotes/origin/{short8}"),
                (f"refs/tags/{short7}", decoy, f"refs/tags/{short7}"),
                ("main", target, "refs/remotes/origin/main"),
                ("origin/main", target, "refs/remotes/origin/main"),
            ]
            for base_ref, exp_sha, exp_ref in explicit_cases:
                with self.subTest(base_ref=base_ref):
                    proc, kv = resolve_dispatch(base_ref)
                    self.assertEqual(proc.returncode, 0, proc.stderr)
                    self.assertEqual(kv.get("PLAN_BASE"), exp_sha, kv)
                    self.assertEqual(kv.get("PLAN_BASE_REF"), exp_ref, kv)
                    self.assertEqual(kv.get("PLAN_MODE"), "auto")

    @unittest.skipIf(shutil.which("pwsh") is None, "本机没有 pwsh，workflow 脚本由云端 windows-latest 验收")
    def test_push_event_forces_full_mode_and_resolves_before_or_parent(self):
        """EVENT_NAME=push 时 PLAN_MODE 恒为 full（强制全量审计），基线取 github.event.before 或全零时的 HEAD~1。"""
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            origin = tmp_path / "origin.git"
            origin.mkdir()
            subprocess.run(["git", "init", "--bare", "-b", "main", str(origin)], check=True, capture_output=True, env=clean_env())

            seed = TempGitRepo(tmp_path)
            c1 = seed.commit({"docs/a.md": "c1\n"})
            c2 = seed.commit({"docs/a.md": "c2\n"})
            subprocess.run(["git", "push", str(origin), "main:refs/heads/main"], cwd=seed.root, check=True, capture_output=True, env=clean_env())

            runner = tmp_path / "runner"
            subprocess.run(
                ["git", "clone", "--no-local", "--branch", "main", str(origin), str(runner)],
                check=True, capture_output=True, env=clean_env(),
            )

            # 远端再前进一个 commit C3（不在 runner 本地历史中），验证缺失 before 会严格 fetch
            c3 = seed.commit({"docs/a.md": "c3\n"})
            subprocess.run(["git", "push", str(origin), "main:refs/heads/main"], cwd=seed.root, check=True, capture_output=True, env=clean_env())

            # 另一个只有单个根提交的仓库（无 HEAD~1）
            single_dir = tmp_path / "single-root"
            single_dir.mkdir()
            for args in (
                ["init", "-b", "main", str(single_dir)],
                ["-C", str(single_dir), "config", "user.name", "t"],
                ["-C", str(single_dir), "config", "user.email", "t@e.invalid"],
            ):
                subprocess.run(["git", *args], check=True, capture_output=True, env=clean_env())
            (single_dir / "README.md").write_text("root\n", encoding="utf-8")
            subprocess.run(["git", "add", "README.md"], cwd=single_dir, check=True, capture_output=True, env=clean_env())
            subprocess.run(
                ["git", "-c", "commit.gpgsign=false", "commit", "--no-gpg-sign", "-m", "root"],
                cwd=single_dir, check=True, capture_output=True, env=clean_env(),
            )
            root_only_sha = subprocess.run(
                ["git", "rev-parse", "HEAD"], cwd=single_dir, check=True, capture_output=True, text=True, env=clean_env()
            ).stdout.strip()

            # 抽取 workflow 的 Resolve and fetch explicit base ref 脚本（复用同类的解析逻辑）
            extractor = WorkflowBaseRefResolutionTest()
            script_text = WorkflowBaseRefResolutionTest._extract_pwsh(extractor)
            ps1 = tmp_path / "resolve_push.ps1"
            ps1.write_text(script_text, encoding="utf-8")

            def run_push(cwd: Path, before: str) -> tuple[subprocess.CompletedProcess[str], dict[str, str]]:
                gh_env = tmp_path / f"gh_env_{os.urandom(4).hex()}.txt"
                gh_env.write_text("", encoding="utf-8")
                env = clean_env({
                    "EVENT_NAME": "push",
                    "PR_BASE_REF": "",
                    "DISPATCH_BASE_REF": "should-not-be-used-for-push",
                    "DISPATCH_MODE": "auto",
                    "PUSH_BEFORE": before,
                    "GITHUB_ENV": str(gh_env),
                })
                proc = subprocess.run(
                    ["pwsh", "-NoProfile", "-NonInteractive", "-File", str(ps1)],
                    cwd=cwd, env=env, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=60,
                )
                kv = dict(
                    item.split("=", 1) for item in gh_env.read_text(encoding="utf-8").splitlines() if "=" in item
                )
                return proc, kv

            # 1. 正常 before（C1）→ PLAN_MODE=full，PLAN_BASE=before
            proc, kv = run_push(runner, c1)
            self.assertEqual(proc.returncode, 0, proc.stderr)
            self.assertEqual(kv.get("PLAN_MODE"), "full")
            self.assertEqual(kv.get("PLAN_BASE"), c1)

            # 2. 全零 PUSH_BEFORE → 回退 HEAD~1（runner HEAD 为 C2，HEAD~1 为 C1）
            proc, kv = run_push(runner, "0" * 40)
            self.assertEqual(proc.returncode, 0, proc.stderr)
            self.assertEqual(kv.get("PLAN_MODE"), "full")
            self.assertEqual(kv.get("PLAN_BASE"), c1)

            # 3. 本地缺失的 before（C3）→ 严格 fetch 后解析到 C3
            proc, kv = run_push(runner, c3)
            self.assertEqual(proc.returncode, 0, proc.stderr)
            self.assertEqual(kv.get("PLAN_MODE"), "full")
            self.assertEqual(kv.get("PLAN_BASE"), c3)

            # 4. 全零且无父提交的根提交仓库 → 取 HEAD 本身
            proc, kv = run_push(single_dir, "0" * 40)
            self.assertEqual(proc.returncode, 0, proc.stderr)
            self.assertEqual(kv.get("PLAN_MODE"), "full")
            self.assertEqual(kv.get("PLAN_BASE"), root_only_sha)

    def test_workflow_phase2_step_conditions_and_order(self):
        """workflow 第二阶段契约：main push 全量审计、先算计划再按 task_* 条件安装、verify.py 与 E2E 按输出执行。"""
        lines = (ROOT / ".github" / "workflows" / "pr-verification.yml").read_text(encoding="utf-8").splitlines()
        text = "\n".join(lines)
        self.assertIn("push:\n    branches:\n      - main", text)
        self.assertIn("permissions:\n  contents: read", text)
        self.assertIn("name: PR Verify", text)
        self.assertIn("cancel-in-progress: ${{ github.event_name == 'pull_request' }}", text)

        blocks: list[tuple[str, str]] = []
        for i, line in enumerate(lines):
            if line.startswith("      - name: "):
                name = line[len("      - name: "):].strip()
                body = [line]
                for nxt in lines[i + 1:]:
                    if nxt.startswith("      - ") or (nxt and not nxt.startswith(" ")):
                        break
                    body.append(nxt)
                blocks.append((name, "\n".join(body)))
        names = [n for n, _ in blocks]
        by_name = dict(blocks)

        self.assertLess(names.index("Check out PR and full history"), names.index("Set up Python 3.12"))
        self.assertLess(names.index("Set up Python 3.12"), names.index("Resolve and fetch explicit base ref"))
        self.assertLess(names.index("Resolve and fetch explicit base ref"), names.index("Compute verification plan"))
        self.assertLess(names.index("Compute verification plan"), names.index("Set up Node 24 LTS"))
        self.assertLess(
            names.index("Install the integrity-checked quality tool"),
            names.index("Run planned verification against resolved base"),
        )
        self.assertLess(
            names.index("Run planned verification against resolved base"),
            names.index("Run browser end-to-end tests"),
        )

        def if_expr(block: str) -> str | None:
            for ln in block.splitlines():
                if ln.startswith("        if:"):
                    return ln[len("        if:"):].strip()
            return None

        self.assertIn("id: plan", by_name["Compute verification plan"])

        for name, expected_tasks in (
            ("Set up Node 24 LTS", ("task_frontend", "task_build", "task_e2e")),
            ("Set up Go from the module manifest", ("task_backend", "task_build")),
            ("Install locked client dependencies", ("task_frontend", "task_build", "task_e2e")),
            ("Install the integrity-checked quality tool", ("task_frontend",)),
            ("Configure Playwright browser cache path", ("task_e2e",)),
            ("Cache Playwright Chromium", ("task_e2e",)),
            ("Run browser end-to-end tests", ("task_e2e",)),
        ):
            expr = if_expr(by_name[name])
            self.assertIsNotNone(expr, name)
            self.assertIn("steps.plan.outputs.", expr)
            self.assertNotIn("client/src", expr)
            for task in expected_tasks:
                self.assertIn(f"steps.plan.outputs.{task} == 'true'", expr)
        # 质量工具仅随 frontend 安装，不随 build 安装
        self.assertNotIn("task_build", if_expr(by_name["Install the integrity-checked quality tool"]) or "")

        chromium_if = if_expr(by_name["Install Playwright Chromium"]) or ""
        self.assertIn("steps.plan.outputs.task_e2e == 'true'", chromium_if)
        self.assertIn("steps.playwright-cache.outputs.cache-hit != 'true'", chromium_if)

        verify_block = by_name["Run planned verification against resolved base"]
        self.assertIsNone(if_expr(verify_block), "verify.py 步骤无 if，始终执行以跑 docs 门禁")
        self.assertIn("steps.plan.outputs.tasks", verify_block)
        self.assertIn("python packaging/verify.py --base $env:PLAN_BASE --tasks $env:PLAN_TASKS", verify_block)


class SubmoduleIgnoreConfigTest(unittest.TestCase):
    def test_gitlink_change_detected_despite_diff_and_gitmodules_ignore_all(self):
        """仓库配置 diff.ignoreSubmodules=all 与 .gitmodules ignore=all 时，gitlink 改动也不能被隐藏。

        同时改普通文档 docs/a.md 与 160000 gitlink 指针：公开 CLI 必须因 non_regular_file 返回 full，
        绝不能因 gitlink 被配置忽略而误判成纯文档 docs。
        """
        with tempfile.TemporaryDirectory() as tmp:
            repo = TempGitRepo(Path(tmp))
            c1 = repo.commit({"README.md": "base\n"})
            other = repo.commit({"README.md": "other\n"})
            repo.git("switch", "-C", "sub-work", c1)
            repo.git("config", "diff.ignoreSubmodules", "all")

            # 干净构造 base（含 gitlink + .gitmodules + docs/a.md）
            repo.git("update-index", "--add", "--cacheinfo", f"160000,{c1},sub/mod")
            (repo.root / ".gitmodules").write_text(
                '[submodule "sub/mod"]\n\tpath = sub/mod\n\turl = https://example.invalid/sub.git\n\tignore = all\n',
                encoding="utf-8",
            )
            (repo.root / "docs").mkdir(exist_ok=True)
            (repo.root / "docs" / "a.md").write_text("v1\n", encoding="utf-8")
            repo.git("add", ".gitmodules", "docs/a.md")
            repo.git("update-index", "--add", "--cacheinfo", f"160000,{c1},sub/mod")
            repo.git("commit", "--no-gpg-sign", "--allow-empty", "-m", "base with gitlink and docs/a.md")
            base = repo.git("rev-parse", "HEAD").stdout.strip()

            # 下一步：只改普通文档 docs/a.md + 移动 gitlink 指针（也验证 diff 不为空）
            (repo.root / "docs" / "a.md").write_text("v2\n", encoding="utf-8")
            repo.git("add", "docs/a.md")
            repo.git("update-index", "--cacheinfo", f"160000,{other},sub/mod")
            repo.git("commit", "--no-gpg-sign", "-m", "doc + gitlink bump")
            tip = repo.git("rev-parse", "HEAD").stdout.strip()

            # 反证：不加 --ignore-submodules=none 的原生 git diff 只看见 docs/a.md，完全漏掉 sub/mod gitlink
            plain_diff = repo.git("diff", "--raw", "-z", "-M", base, tip, "--").stdout
            self.assertIn("docs/a.md", plain_diff)
            self.assertNotIn("sub/mod", plain_diff, "前提校验失败：无 --ignore-submodules=none 时 git diff 应隐藏 gitlink")

            # 直接验证去掉 --ignore-submodules=none 后判定器确实把该提交误判成纯文档 docs（证明测试非恒真）
            source = CI_PLAN.read_text(encoding="utf-8")
            self.assertEqual(source.count('"--ignore-submodules=none"'), 1)
            mutated_script = Path(tmp) / "ci_plan_without_ignore_none.py"
            mutated_script.write_text(source.replace('"--ignore-submodules=none", ', ""), encoding="utf-8")
            mutated = subprocess.run(
                [sys.executable, str(mutated_script), "--base", base, "--head", tip, "--format", "json"],
                cwd=repo.root, env=clean_env(), capture_output=True, text=True, encoding="utf-8",
            )
            self.assertEqual(mutated.returncode, 0, mutated.stderr)
            self.assertEqual(
                json.loads(mutated.stdout)["mode"], "docs",
                "反事实检查：撤掉 --ignore-submodules=none 后计划应退化为错误的纯文档 docs 模式",
            )

            # 公开 CLI 必须穿透 ignore 配置看到 gitlink 160000，并整份回退 full
            plan = repo.plan_json("--base", base, "--head", tip)
            self.assertEqual(plan["mode"], "full", plan)
            self.assertEqual(plan["tasks"], ALL_TASKS)
            sub_entries = [e for e in plan["entries"] if e["path"] == "sub/mod"]
            self.assertTrue(sub_entries, f"entries 中应包含 sub/mod gitlink 变更：{plan['entries']}")
            self.assertEqual(sub_entries[0]["rule"], "non_regular_file")
            self.assertEqual(sub_entries[0]["src_mode"], "160000")
            self.assertEqual(sub_entries[0]["dst_mode"], "160000")
            self.assertIn("docs/a.md", [e["path"] for e in plan["entries"]])


if __name__ == "__main__":
    unittest.main()
