#!/usr/bin/env python3
"""变更判定器（#291）：把相对比较基线的改动转换为验证计划（模式、排序任务组和命中原因）。

只依赖 Python 标准库与 Git（任务组命令复用 verify.py 的 TASK_COMMANDS 与命令常量，不重复维护命令清单）。
第一阶段（#311）仅报告建议计划；第二阶段（#291）由 workflow 按输出 tasks 与 task_* 选择安装和执行范围。
"""

import argparse
from collections.abc import Iterable, Mapping
import json
import os
from pathlib import Path
import re
import subprocess
import sys

TASK_ORDER = ("docs", "frontend", "backend", "packaging", "build", "e2e")
SHA_RE = re.compile(r"[0-9a-f]{40}")
HEX_SHA_PREFIX_RE = re.compile(r"[0-9a-fA-F]{7,40}")

E2E_COMMAND = ["npm", "--prefix", "client", "run", "e2e"]

TASK_DESCRIPTIONS: Mapping[str, str] = {
    "docs": "文档门禁（Windows 完整性预检 + 版本/更新说明/文档契约预检，不需要前端依赖）",
    "frontend": "前端（typecheck + lint:dead + 全量 Vitest LCOV + 复用 LCOV 的 CRAP/DRY 质量门禁）",
    "backend": "后端（go test ./... + 诊断包 go test -race ./desktop/internal/diagnostics/...）",
    "packaging": "打包（packaging/tests 完整单测，含发布、签名、版本、安装器契约）",
    "build": "构建（packaging/build_desktop.py --debug --skip-install 桌面 debug 构建）",
    "e2e": "浏览器 E2E（npm --prefix client run e2e，Vite + Chromium Playwright）",
}

MODE_LABELS = {"docs": "文档", "tiered": "分档", "full": "全量"}


def _task_commands() -> dict[str, tuple[list[str], ...]]:
    # 延迟导入 verify：verify.py 在顶层 import ci_plan 而不会有循环导入；命令映射单一来源为 verify.TASK_COMMANDS。
    import verify

    return {**verify.TASK_COMMANDS, "e2e": (E2E_COMMAND,)}


def commands_for_tasks(tasks: Iterable[str], base: str | None = None) -> list[list[str]]:
    """返回所选任务组对应的命令列表：按 TASK_ORDER 稳定展开、按命令去重，质量门禁带显式 --base。"""
    import verify

    task_commands = _task_commands()
    selected = set(tasks)
    unknown = selected.difference(TASK_ORDER)
    if unknown:
        raise ValueError(f"未知任务组：{sorted(unknown)}")
    ordered: list[list[str]] = []
    seen: set[tuple[str, ...]] = set()
    for group in TASK_ORDER:
        if group not in selected:
            continue
        for command in task_commands[group]:
            cmd = list(command)
            if base and command == verify.QUALITY:
                cmd += ["--base", base]
            key = tuple(cmd)
            if key not in seen:
                seen.add(key)
                ordered.append(cmd)
    return ordered

ROOT_DOCS = ("AGENTS.md", "CODING_STANDARDS.md", "GLOSSARY.md", "README.md")

# 验证器、质量门禁、变更判定器自身及其直接单测：任何改动必须全量（US 13）。
SELF_CHECK_PATHS = frozenset({
    "packaging/verify.py", "packaging/tests/test_verify.py",
    "packaging/quality.py", "packaging/tests/test_quality.py",
    "packaging/ci_plan.py", "packaging/tests/test_ci_plan.py",
})
DEPENDENCY_MANIFESTS = frozenset({
    "go.mod", "go.sum", "go.work", "go.work.sum",
    "client/package.json", "client/package-lock.json",
})
PRODUCT_CONFIGS = frozenset({"mygo.config.ts"})
SHARED_CONFIG_EXACT = frozenset({
    ".gitattributes", ".gitignore", "client/.gitignore", "client/tsconfig.json",
})
QUALITY_CONFIGS = frozenset({"uml-quality.json", "examples/kacha.policy.edn"})
# 000000 只出现在新增/删除的空侧，表示「无对象」而非文件类型；100644/100755 是普通文件。
REGULAR_FILE_MODES = frozenset({"000000", "100644", "100755"})
MODE_TOKEN_RE = re.compile(r"[0-7]{6}")

# packaging/tests/test_feedback_contract_sync.py 跨语言读取的反馈/脱敏同步契约文件（改动按共享契约全量）。
FEEDBACK_SYNC_PATHS = frozenset({
    "client/src/core/feedback.ts",
    "desktop/internal/feedbackservice/feedbackservice.go",
    "client/src/ui/redaction.parity.test.ts",
    "desktop/internal/redaction/parity_test.go",
})
# packaging/tests/test_release_repo.py 与 test_installer_include.py 读取的 Go 端发布/安装器契约声明
# （精确到单个文件，不扩大普通 desktop/**/*.go 的 tiered 规则）。
RELEASE_CONTRACT_PATHS = frozenset({
    "desktop/internal/updateservice/service.go",
})


class PlanError(RuntimeError):
    """基线缺失、历史不完整或 Git 读取失败。"""


def _git(repo: Path, *args: str) -> bytes:
    try:
        run = subprocess.run(
            ["git", "-c", "core.quotepath=false", *args],
            cwd=str(repo), capture_output=True, check=False,
        )
    except OSError as error:
        raise PlanError(f"无法执行 Git：{error}") from error
    if run.returncode != 0:
        detail = run.stderr.decode("utf-8", errors="replace").strip()
        raise PlanError(f"git {' '.join(args)} 失败（退出码 {run.returncode}）：{detail}")
    return run.stdout


def _resolve_hex_prefix(repo: Path, ref: str, label: str) -> str:
    """只用对象库 OID 前缀消歧解析十六进制 SHA/短 SHA，不走 refs/tags 查找。

    git rev-parse <hex>^{commit} 会优先匹配同名本地 tag（tag 指向别的 commit 时被劫持）。
    这里用 `git rev-parse --disambiguate=<lowerHex>`（只查对象库 OID），要求恰好唯一 1 个匹配且类型为 commit。
    """
    lower = ref.lower()
    raw = _git(repo, "rev-parse", f"--disambiguate={lower}")
    oids = [line.strip() for line in raw.decode("ascii", errors="strict").splitlines() if line.strip()]
    if len(oids) != 1 or not SHA_RE.fullmatch(oids[0]):
        raise PlanError(
            f"{label}短 SHA/前缀 {ref} 在对象库中匹配到 {len(oids)} 个 OID"
            f"（必须恰好唯一匹配 1 个对象，同名 tag 不计入；请提供 40 位完整 SHA 或完整分支/tag 引用）"
        )
    oid = oids[0]
    obj_type = _git(repo, "cat-file", "-t", oid).decode("ascii", errors="strict").strip()
    if obj_type != "commit":
        raise PlanError(f"{label}短 SHA/前缀 {ref}（解析为对象 {oid}）类型为 {obj_type!r}，不是 commit")
    return oid


def _resolve_commit(repo: Path, ref: str, label: str) -> str:
    """解析引用为 commit SHA，避免裸分支名/短 SHA 被同名 tag 劫持。

    只把构造出的完整 refs/... 交给 rev-parse，不把用户输入原样作为 revision 表达式求值；
    7–40 位十六进制输入一律走对象库 OID 前缀消歧。
    """
    if not ref or ref.startswith("-") or any(ord(ch) < 32 or ch.isspace() for ch in ref):
        raise PlanError(f"{label}引用无效：{ref!r}")
    if HEX_SHA_PREFIX_RE.fullmatch(ref):
        return _resolve_hex_prefix(repo, ref, label)
    if ref == "HEAD":
        candidates = ["HEAD"]
    elif ref.startswith("refs/"):
        candidates = [ref]
    elif ref.startswith("origin/"):
        candidates = [f"refs/remotes/{ref}"]
    else:
        candidates = [f"refs/heads/{ref}", f"refs/remotes/{ref}", f"refs/tags/{ref}"]
    for candidate in candidates:
        try:
            raw = _git(repo, "rev-parse", "--verify", "--quiet", f"{candidate}^{{commit}}")
        except PlanError:
            continue
        sha = raw.decode("utf-8", errors="replace").strip()
        if SHA_RE.fullmatch(sha):
            return sha
    raise PlanError(f"找不到{label}提交 {ref}（引用不存在、不是提交或分支/tag 解析失败）")


def _is_docs(path: str) -> bool:
    if path in ROOT_DOCS:
        return True
    if not path.endswith(".md"):
        return False
    if path.startswith("docs/") and not path.startswith("docs/release/"):
        return True
    return path.startswith("packaging/") and path.count("/") == 1


def _client_root_config(path: str) -> bool:
    """client/ 顶层的 *.config.*（vite/playwright/knip 等多份配置）属于共享配置。"""
    if not path.startswith("client/"):
        return False
    name = path[len("client/"):]
    return "/" not in name and ".config." in name


def _classify_single_path(path: str) -> tuple[str, str, list[str], str]:
    """返回 (分类标签, 规则标识, 贡献任务组, 规则说明)；分类标签为 full 或 unknown 时整份计划回退全量。"""
    # 第一步：全量规则优先于一切分档（共享契约、发布文档、产品构建配置、质量配置、依赖清单、CI、验证器自身、共享配置）。
    if (
        path.startswith("contracts/")
        or path.startswith("client/fixtures/")
        or path in FEEDBACK_SYNC_PATHS
        or path in RELEASE_CONTRACT_PATHS
    ):
        return "full", "shared_contract", list(TASK_ORDER), "共享契约/跨语言测试夹具或跨语言同步契约文件（前后端与打包测试共同读取）"
    if path.startswith("docs/release/"):
        return "full", "release_docs", list(TASK_ORDER), "发布文档（changelog 被前端 import、单测与构建门禁共同读取）"
    if path in PRODUCT_CONFIGS:
        return "full", "product_config", list(TASK_ORDER), "产品构建与唯一版本配置"
    if path.startswith("installer/") or path.startswith("resources/"):
        return "full", "product_config", list(TASK_ORDER), "产品构建/安装器/运行时资源"
    if path in QUALITY_CONFIGS or (_client_root_config(path) and ".knip." in path):
        return "full", "quality_config", list(TASK_ORDER), "质量门禁或架构策略配置"
    if path in DEPENDENCY_MANIFESTS:
        return "full", "dependency_manifest", list(TASK_ORDER), "依赖清单/模块声明"
    if path.startswith(".github/") or path.startswith(".githooks/"):
        return "full", "ci_config", list(TASK_ORDER), "CI / Git 钩子配置"
    if path in SELF_CHECK_PATHS:
        return "full", "verifier_self", list(TASK_ORDER), "验证器、质量门禁或变更判定器自身及其测试"
    if path in SHARED_CONFIG_EXACT or _client_root_config(path):
        return "full", "shared_config", list(TASK_ORDER), "仓库或前端共享构建/编译配置"
    if path.startswith("tools/"):
        return "full", "release_tooling", list(TASK_ORDER), "发布/签名跨层工具（go test 与打包测试共同读取）"

    # 第二步：对其余路径归类，最后取任务并集（文档任务始终选中）。
    if _is_docs(path):
        return "docs", "docs", ["docs"], "文档路径（仅运行文档门禁）"
    if path in ("client/index.html", "client/e2e.html"):
        return "frontend", "frontend_entry_html", ["docs", "frontend", "build", "e2e"], "前端入口 HTML"
    if path.startswith("client/src/"):
        if path.endswith((".ts", ".tsx", ".css", ".json", ".md")):
            return "frontend", "frontend_source", ["docs", "frontend", "build", "e2e"], "前端包源码/资源"
        return "unknown", "unknown_file_type", list(TASK_ORDER), "前端目录内未识别文件类型（回退全量）"
    if path.startswith("client/e2e/"):
        if path.endswith((".ts", ".tsx", ".html")):
            return "frontend", "frontend_e2e", ["docs", "frontend", "build", "e2e"], "浏览器 E2E 用例（tsconfig 覆盖 e2e）"
        return "unknown", "unknown_file_type", list(TASK_ORDER), "E2E 目录内未识别文件类型（回退全量）"
    if path.startswith("desktop/"):
        if path.endswith(".go") or "/testdata/" in path:
            return "backend", "desktop_go", ["docs", "backend", "build"], "桌面 Go 模块代码或测试数据"
        return "unknown", "unknown_file_type", list(TASK_ORDER), "桌面目录内非 Go 文件类型（回退全量）"
    if path.startswith("packaging/") and path.endswith(".py"):
        return "packaging", "packaging_script", ["docs", "packaging", "build"], "打包脚本或打包测试（完整 packaging 套件）"
    return "unknown", "unknown_path", list(TASK_ORDER), "未知路径（回退全量）"


def classify_paths(records: list[tuple[str, str, str, list[str]]]) -> dict:
    """records 每项为 (status, src_mode, dst_mode, [path, ...])，来自 git diff --raw -z。"""
    entries = []
    tasks: set[str] = {"docs"}
    full_hits = 0
    for status, src_mode, dst_mode, paths in records:
        is_rename = status.startswith(("R", "C")) and len(paths) == 2
        pairs = (
            [(paths[0], "old", paths[1]), (paths[1], "new", paths[0])]
            if is_rename else [(path, None, None) for path in paths]
        )
        for path, role, other in pairs:
            role_label = "重命名旧路径" if role == "old" else ("重命名新路径" if role == "new" else "")
            mode_note = f"{src_mode}→{dst_mode}"
            if status.startswith("T"):
                category, rule, path_tasks = "full", "type_change", list(TASK_ORDER)
                label = f"文件类型变化（T，mode {mode_note}）强制回退全量"
            elif src_mode not in REGULAR_FILE_MODES or dst_mode not in REGULAR_FILE_MODES:
                category, rule, path_tasks = "full", "non_regular_file", list(TASK_ORDER)
                label = f"非普通文件（符号链接 120000 / 子模块 160000 等，mode {mode_note}）强制回退全量"
            else:
                category, rule, path_tasks, label = _classify_single_path(path)
                label = f"{label}（mode {mode_note}）"
            if category in ("full", "unknown"):
                full_hits += 1
            entries.append({
                "status": status,
                "src_mode": src_mode,
                "dst_mode": dst_mode,
                "path": path,
                "path_role": role,
                "other_path": other,
                "category": category,
                "rule": rule,
                "tasks": path_tasks,
                "reason": f"{role_label}{label}：{path}（{status}）→ {', '.join(path_tasks)}",
            })
            tasks.update(path_tasks)
    if not records:
        mode = "full"
        tasks = set(TASK_ORDER)
        reasons = ["空 diff：merge-base 与比较终点之间没有文件改动，按安全策略回退全量"]
    elif full_hits:
        mode = "full"
        tasks = set(TASK_ORDER)
        reasons = [f"全量优先：命中 {full_hits} 条全量/未知回退规则，覆盖其余分档并集，整份计划全量"]
        reasons.extend(entry["reason"] for entry in entries)
    elif tasks == {"docs"}:
        mode = "docs"
        reasons = ["全部为文档路径，仅运行文档门禁（Windows 完整性 + 文档/版本契约预检）"]
        reasons.extend(entry["reason"] for entry in entries)
    else:
        mode = "tiered"
        reasons = ["未命中全量规则，对全部改动路径取任务并集（文档任务始终选中）"]
        reasons.extend(entry["reason"] for entry in entries)
    ordered = [task for task in TASK_ORDER if task in tasks]
    return {"mode": mode, "tasks": ordered, "summary": reasons[0], "entries": entries, "reasons": reasons}


def build_plan(repo: Path, base: str, head: str, requested_mode: str = "auto") -> dict:
    if not repo.is_dir():
        raise PlanError(f"Git 仓库目录不存在：{repo}")
    shallow = _git(repo, "rev-parse", "--is-shallow-repository").decode("utf-8", errors="replace").strip()
    if shallow == "true":
        raise PlanError("仓库为浅克隆（Git 历史不完整），merge-base 可能被截断；请使用完整历史（fetch-depth: 0）后重跑")
    base_sha = _resolve_commit(repo, base, "比较基线")
    head_sha = _resolve_commit(repo, head, "比较终点")
    try:
        merge_base_raw = _git(repo, "merge-base", base_sha, head_sha).decode("ascii", errors="replace").split()
    except PlanError as error:
        raise PlanError(f"无法求 {base} 与 {head} 的 merge-base（无共同祖先或 Git 失败）：{error}") from error
    if not merge_base_raw:
        raise PlanError(f"{base} 与 {head} 没有共同祖先（merge-base 为空）")
    merge_base = merge_base_raw[0]
    raw = _git(repo, "diff", "--raw", "-z", "-M", "--ignore-submodules=none", "--no-ext-diff", "--no-textconv",
               merge_base, head_sha, "--")
    # 每条记录格式：":<src_mode> <dst_mode> <src_sha> <dst_sha> <status>\0<path1>\0[<path2>\0]"（-z 下路径间用 NUL 分隔）。
    tokens = raw.decode("utf-8", errors="strict").split("\0")
    end = len(tokens) - 1 if tokens and tokens[-1] == "" else len(tokens)
    records: list[tuple[str, str, str, list[str]]] = []
    i = 0
    while i < end:
        header = tokens[i]
        i += 1
        parts = header.split(" ")
        if not header.startswith(":") or len(parts) != 5:
            raise PlanError(f"git diff --raw 头格式异常：{header!r}")
        src_mode, dst_mode, _src_sha, _dst_sha, status = parts[0][1:], *parts[1:]
        if not (MODE_TOKEN_RE.fullmatch(src_mode) and MODE_TOKEN_RE.fullmatch(dst_mode)) or not status:
            raise PlanError(f"git diff --raw mode/status 异常：{header!r}")
        count = 2 if status.startswith(("R", "C")) else 1
        if i + count > end:
            raise PlanError("git diff --raw 缺少路径字段")
        paths = tokens[i:i + count]
        if any(not path for path in paths):
            raise PlanError("git diff --raw 出现空路径")
        records.append((status, src_mode, dst_mode, paths))
        i += count
    result = classify_paths(records)
    if requested_mode == "full":
        result["mode"] = "full"
        result["tasks"] = list(TASK_ORDER)
        result["reasons"] = [
            "手工指定 mode=full 强制全量：计划模式为全量，选中全部六个任务组"
        ] + result["reasons"]
        result["summary"] = result["reasons"][0]
    result.update({
        "requested_mode": requested_mode,
        "base": base,
        "base_sha": base_sha,
        "head": head,
        "head_sha": head_sha,
        "merge_base": merge_base,
    })
    return result


def write_github_outputs(plan: Mapping, output_path: Path) -> None:
    """向 GITHUB_OUTPUT 追加单行 key=value（只写受控枚举/SHA/布尔值，不写裸路径，杜绝换行注入）。"""
    tasks = list(plan["tasks"])
    lines = [
        f"mode={plan['mode']}",
        f"requested_mode={plan['requested_mode']}",
        f"tasks={','.join(tasks)}",
        f"merge_base={plan['merge_base']}",
        f"base_sha={plan['base_sha']}",
        f"head_sha={plan['head_sha']}",
    ]
    for group in TASK_ORDER:
        lines.append(f"task_{group}={'true' if group in tasks else 'false'}")
    with open(output_path, "a", encoding="utf-8", newline="\n") as handle:
        for line in lines:
            handle.write(line + "\n")


def render_text(plan: dict) -> str:
    lines = [
        "=== 变更验证计划（#291） ===",
        f"模式: {plan['mode']}（{MODE_LABELS[plan['mode']]}）",
        f"请求模式: {plan['requested_mode']}",
        f"比较基线: {plan['base']} ({plan['base_sha']})",
        f"merge-base: {plan['merge_base']}",
        f"比较终点: {plan['head']} ({plan['head_sha']})",
        f"建议任务组: {', '.join(plan['tasks'])}",
        "任务组矩阵:",
        *(
            f"  {'选中' if group in plan['tasks'] else '未选中'}  {group:<9}  {TASK_DESCRIPTIONS[group]}"
            for group in TASK_ORDER
        ),
        "命中原因与路径分类:",
        *(f"  - {reason.replace(chr(13), ' ').replace(chr(10), ' ')}" for reason in plan["reasons"]),
    ]
    return "\n".join(lines) + "\n"


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--base", required=True, help="比较基线引用（分支、标签或提交 SHA）")
    parser.add_argument("--head", default="HEAD", help="比较终点引用（默认 HEAD）")
    parser.add_argument("--mode", choices=("auto", "full"), default="auto",
                        help="auto 按路径规则判定；full 强制全量计划")
    parser.add_argument("--repo", default=".", help="Git 仓库路径（默认当前目录）")
    parser.add_argument("--format", choices=("text", "json"), default="text")
    parser.add_argument("--github-output", action="store_true",
                        help="把结构化计划输出追加写入环境变量 GITHUB_OUTPUT 指定的文件")
    args = parser.parse_args(argv)

    github_output: Path | None = None
    if args.github_output:
        raw_output = os.environ.get("GITHUB_OUTPUT", "").strip()
        if not raw_output:
            print("变更判定失败：指定了 --github-output，但环境变量 GITHUB_OUTPUT 未设置", file=sys.stderr, flush=True)
            return 2
        github_output = Path(raw_output)

    try:
        plan = build_plan(Path(args.repo).resolve(), args.base, args.head, args.mode)
    except PlanError as error:
        print(f"变更判定失败：{error}", file=sys.stderr, flush=True)
        return 2
    except (OSError, UnicodeDecodeError) as error:
        print(f"变更判定失败：读取 Git 数据出错：{error}", file=sys.stderr, flush=True)
        return 2

    if github_output is not None:
        try:
            write_github_outputs(plan, github_output)
        except OSError as error:
            print(f"变更判定失败：写入 GITHUB_OUTPUT 失败：{error}", file=sys.stderr, flush=True)
            return 2

    if args.format == "json":
        sys.stdout.write(json.dumps(plan, ensure_ascii=False, indent=2) + "\n")
    else:
        sys.stdout.write(render_text(plan))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
