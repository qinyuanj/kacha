"""#245 / #314：跟踪树里不能出现安装产物或已退役的 Rust / Tauri / 旧服务端文件。

client/node_modules 曾以 mode 120000（符号链接）被提交，blob 内容是某台机器的绝对路径
D:/dev/github/kacha/client/node_modules；构建期 npm ci 把它换成真实目录，于是每次构建后
工作树都多一条 " D client/node_modules"。仓库的 .gitignore 早就忽略 node_modules/，所以
这条跟踪本身就是误跟踪。规则唯一定义在 packaging/verify.py（供所有 --tasks 公共预检复用），
这里守住规则本身、负向用例与当前真实跟踪树。
"""

from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import verify

ROOT = Path(__file__).resolve().parents[2]
"""仓库根：packaging/tests/test_repo_hygiene.py 往上三级。"""

tracked_paths = verify.tracked_paths
legacy_stack_offenders = verify.legacy_stack_offenders


class TrackedTreeTest(unittest.TestCase):
    def test_no_node_modules_path_is_tracked(self):
        problems = verify.tracked_tree_problems(tracked_paths(ROOT))
        self.assertEqual(problems, [], "#245：node_modules 是安装产物，只能由 npm ci 生成，不该进跟踪树")

    def test_no_rust_or_legacy_stack_path_is_tracked(self):
        paths = tracked_paths(ROOT)
        offenders = legacy_stack_offenders(paths)
        self.assertEqual(offenders, [], "#314：Rust、Tauri 与旧服务端目录已退出仓库，不得重新提交跟踪文件")
        self.assertEqual(verify.tracked_tree_problems(paths), [])

    def test_legacy_stack_offender_rules_catch_each_forbidden_pattern(self):
        """负向用例：逐条验证每条禁用规则单独触发，且不误伤相近的合法路径。"""
        cases = [
            (["server/main.go"], ["server/main.go"]),
            (["server/internal/api/handler.rs"], ["server/internal/api/handler.rs"]),
            (["client/src-tauri/tauri.conf.json"], ["client/src-tauri/tauri.conf.json"]),
            (["client/src-tauri/src/main.rs"], ["client/src-tauri/src/main.rs"]),
            (["client/src-tauri/icons/icon.png"], ["client/src-tauri/icons/icon.png"]),
            (["client/src-tauri/README.md"], ["client/src-tauri/README.md"]),
            # #314 评审回归：这些路径在 ci_plan 中不会选中 packaging 任务组，仍必须被规则捕获
            (["client/src/tauri.conf.json"], ["client/src/tauri.conf.json"]),
            (["desktop/internal/localstore/testdata/example.rs"], ["desktop/internal/localstore/testdata/example.rs"]),
            (["desktop/internal/localstore/testdata/Cargo.lock"], ["desktop/internal/localstore/testdata/Cargo.lock"]),
            (["Cargo.toml"], ["Cargo.toml"]),
            (["crates/foo/Cargo.toml"], ["crates/foo/Cargo.toml"]),
            (["Cargo.lock"], ["Cargo.lock"]),
            (["crates/foo/Cargo.lock"], ["crates/foo/Cargo.lock"]),
            (["tauri.conf.json"], ["tauri.conf.json"]),
            (["config/tauri.conf.json"], ["config/tauri.conf.json"]),
            (["scripts/legacy.rs"], ["scripts/legacy.rs"]),
            (["desktop/nested/deep/lib.rs"], ["desktop/nested/deep/lib.rs"]),
        ]
        for paths, expected in cases:
            with self.subTest(paths=paths):
                self.assertEqual(legacy_stack_offenders(paths), expected)
                self.assertTrue(verify.tracked_tree_problems(paths), paths)

    def test_legal_paths_do_not_trigger_tracked_tree_problems(self):
        paths = [
            "serverless/config.json",
            "client/src/server/api.ts",
            "client/src/core/archive.ts",
            "desktop/internal/localstore/localstore.go",
            "packaging/Cargo.toml.bak",
            "docs/cargo.md",
        ]
        self.assertEqual(legacy_stack_offenders(paths), [])
        self.assertEqual(verify.tracked_tree_problems(paths), [])

    def test_node_modules_in_tracked_tree_is_reported(self):
        problems = verify.tracked_tree_problems(["client/node_modules/pkg/index.js"])
        self.assertTrue(any("node_modules" in problem for problem in problems), problems)


if __name__ == "__main__":
    unittest.main()
