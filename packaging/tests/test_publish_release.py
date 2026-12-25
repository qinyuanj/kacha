"""Gitea 发布编排（#317）：五件套双验签门禁、draft 原子翻正、草稿失败重试与禁静默换包。"""

import base64
import contextlib
import hashlib
import http.server
import io
import json
import os
import shutil
import subprocess
import tempfile
import threading
import unittest
from pathlib import Path
from unittest import mock
from urllib.parse import urlsplit

import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import publish_release  # noqa: E402
import release_gate  # noqa: E402


VERSION = "1.5.0"
TAG = "v" + VERSION
BASE_URL = "http://gitea.test"
REPO = "qinyuanj/kacha-cd"
ARCHIVE = f"kacha-{VERSION}-windows-amd64.tar.gz"
INSTALLER = f"kacha-setup-{VERSION}-amd64.exe"
INSTALLER_SIG = INSTALLER + ".sig"
DESCRIPTOR = "update-windows-amd64.json"
CHECKSUMS = "SHA256SUMS"
ARCHIVE_BYTES = b"mygo-archive-bytes"
INSTALLER_BYTES = b"nsis-installer-bytes"
ARCHIVE_URL = f"https://updates.kacha.invalid/updates/{ARCHIVE}"
# 64 字节签名形状；真实 Ed25519 双验签由 Go verifyrelease（BuiltInKeyGateTest）负责。
SIGNATURE = base64.b64encode(bytes(range(64))).decode()
SIGNATURE2 = base64.b64encode(bytes(reversed(range(64)))).decode()
NOTES_BODY = "### 改进\n\n- 一条。"


def descriptor(**overrides: object) -> dict[str, object]:
    """MyGo `mygo build` 写出的 update-windows-amd64.json 形状。"""
    data: dict[str, object] = {
        "version": VERSION,
        "url": ARCHIVE_URL,
        "size": len(ARCHIVE_BYTES),
        "signature": SIGNATURE,
        "signature2": SIGNATURE2,
        "notes": NOTES_BODY,
    }
    data.update(overrides)
    return data


def four_assets(
    desc: dict[str, object] | None = None,
    *,
    omit: set[str] | None = None,
    archive_bytes: bytes = ARCHIVE_BYTES,
    installer_bytes: bytes = INSTALLER_BYTES,
    installer_sig: str = SIGNATURE,
) -> dict[str, bytes]:
    manifest = descriptor() if desc is None else desc
    files = {
        ARCHIVE: archive_bytes,
        INSTALLER: installer_bytes,
        INSTALLER_SIG: (installer_sig + "\n").encode("utf-8"),
        DESCRIPTOR: (json.dumps(manifest, ensure_ascii=False, indent=2) + "\n").encode("utf-8"),
    }
    for name in omit or ():
        files.pop(name, None)
    return files


def format_checksums(files: dict[str, bytes]) -> bytes:
    lines = [f"{hashlib.sha256(files[name]).hexdigest()}  {name}\n" for name in sorted(files)]
    return "".join(lines).encode("utf-8")


class FakeGitea:
    """内存 ReleaseApi 替身：记录每一次远端读/写操作及 draft/prerelease 状态。"""

    def __init__(self):
        self.releases: dict[str, dict] = {}
        self.assets: dict[int, dict[int, dict]] = {}
        self.blobs: dict[str, bytes] = {}
        self.tags: set[str] = set()
        self.calls: list[tuple] = []
        self._release_id = 1
        self._asset_id = 1
        self.fail_upload_filename: str | None = None
        self.corrupt_download_filename: str | None = None
        self.fail_tag_query: bool = False

    def factory(self, base_url, token, owner_repo):
        self.calls.append(("factory", base_url, token, owner_repo))
        return self

    def release_for_tag(self, tag):
        self.calls.append(("release_for_tag", tag))
        rel = self.releases.get(tag)
        return dict(rel) if rel is not None else None

    def tag_exists(self, tag):
        self.calls.append(("tag_exists", tag))
        if self.fail_tag_query:
            raise publish_release.GiteaError("simulated Gitea HTTP 500 on GET /tags")
        return tag in self.tags

    def create_release(self, tag, name, body, *, draft=True, prerelease=False):
        self.calls.append(("create_release", tag, draft, prerelease))
        release = {
            "id": self._release_id,
            "tag_name": tag,
            "name": name,
            "body": body,
            "draft": draft,
            "prerelease": prerelease,
        }
        self._release_id += 1
        self.releases[tag] = release
        self.assets[release["id"]] = {}
        return dict(release)

    def update_release(self, release_id, name, body, *, draft=None, prerelease=None):
        self.calls.append(("update_release", release_id, draft, prerelease))
        rel = self.releases_by_id()[release_id]
        rel["name"] = name
        rel["body"] = body
        if draft is not None:
            rel["draft"] = draft
        if prerelease is not None:
            rel["prerelease"] = prerelease
        # Gitea 行为：正式发行（draft=false）公开时对应 tag 存在；draft=true 草稿不生成 tag。
        if rel["draft"] is False:
            self.tags.add(rel["tag_name"])

    def releases_by_id(self):
        return {r["id"]: r for r in self.releases.values()}

    def list_assets(self, release_id):
        self.calls.append(("list_assets", release_id))
        return [dict(a) for a in self.assets[release_id].values()]

    def download_asset(self, url):
        self.calls.append(("download_asset", url))
        data = self.blobs[url]
        if self.corrupt_download_filename is not None:
            for assets_by_id in self.assets.values():
                for asset in assets_by_id.values():
                    if asset["browser_download_url"] == url and asset["name"] == self.corrupt_download_filename:
                        return data + b"corrupted"
        return data

    def delete_asset(self, release_id, asset_id):
        asset = self.assets[release_id].pop(asset_id)
        self.calls.append(("delete_asset", release_id, asset["name"]))
        self.blobs.pop(asset["browser_download_url"], None)

    def upload_asset(self, release_id, filename, data):
        self.calls.append(("upload_asset", filename))
        if self.fail_upload_filename == filename:
            raise publish_release.GiteaError(f"upload failed: {filename}")
        url = f"http://gitea.test/assets/{self._asset_id}/{filename}"
        self.assets[release_id][self._asset_id] = {
            "id": self._asset_id,
            "name": filename,
            "browser_download_url": url,
        }
        self.blobs[url] = data
        self._asset_id += 1

    def names(self, release_id):
        return sorted(a["name"] for a in self.assets[release_id].values())

    def data(self, release_id, name):
        for asset in self.assets[release_id].values():
            if asset["name"] == name:
                return self.blobs[asset["browser_download_url"]]
        raise KeyError(name)

    def write_calls(self):
        return [c for c in self.calls if c[0] in ("create_release", "update_release", "delete_asset", "upload_asset")]


class RepoFixture(unittest.TestCase):
    """最小仓库：唯一版本清单 + 唯一更新说明；发布目录里放五件套资产。"""

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.release_dir = self.root / "release"
        self.release_dir.mkdir()
        (self.root / "mygo.config.ts").write_text('export default {\n  version: "1.5.0",\n};\n', encoding="utf-8")
        changelog = self.root / "docs" / "release"
        changelog.mkdir(parents=True)
        (changelog / "changelog.md").write_text(
            "# 1.5.0\n\n## 改进\n\n- 一条。\n\n# 1.4.0\n\n## 修复\n\n- 旧的一条。\n",
            encoding="utf-8",
        )
        self.signature_ok = mock.patch.object(release_gate, "verify_release_signatures", lambda *a, **k: None)

    def write_five_assets(
        self,
        files: dict[str, bytes] | None = None,
        *,
        target_dir: Path | None = None,
        checksums_override: bytes | None = None,
        omit_checksums: bool = False,
    ) -> dict[str, bytes]:
        dest = self.release_dir if target_dir is None else target_dir
        dest.mkdir(parents=True, exist_ok=True)
        files = four_assets() if files is None else files
        for name, data in files.items():
            (dest / name).write_bytes(data)
        if not omit_checksums:
            sums = format_checksums(files) if checksums_override is None else checksums_override
            (dest / CHECKSUMS).write_bytes(sums)
            return {**files, CHECKSUMS: sums}
        return dict(files)


class FiveAssetPreflightGateTest(RepoFixture):
    """AC4 前半段：五件套本地门禁不通过时零远端写操作。"""

    def setUp(self):
        super().setUp()
        self.signature_ok.start()
        self.addCleanup(self.signature_ok.stop)
        self.gitea = FakeGitea()

    def run_publish(self, token="token"):
        env = dict(os.environ)
        env.pop("GITEA_TOKEN", None)
        if token is not None:
            env["GITEA_TOKEN"] = token
        out = io.StringIO()
        with mock.patch.dict(os.environ, env, clear=True), contextlib.redirect_stdout(out):
            try:
                result = publish_release.main(
                    ["--release-dir", str(self.release_dir), "--base-url", BASE_URL, "--repo", REPO],
                    repo_root=self.root,
                    client_factory=self.gitea.factory,
                )
            except SystemExit as error:
                result = str(error)
            return result, out.getvalue()

    def test_rejects_non_formal_version_before_paths_tags_or_remote_calls(self):
        for bad_version in ("1.5.0-rc1", "v1.5.0", "1.5", "../1.5.0"):
            with self.subTest(bad_version=bad_version):
                self.gitea = FakeGitea()
                self.write_five_assets()
                with (
                    mock.patch.object(publish_release, "desktop_version", return_value=bad_version),
                    mock.patch.object(release_gate, "verify_release_signatures") as verifier,
                ):
                    code, _ = self.run_publish()
                self.assertNotEqual(code, 0)
                self.assertIn("正式版本号必须", str(code))
                self.assertEqual(self.gitea.calls, [], f"非正式版本 {bad_version} 零远端调用")
                verifier.assert_not_called()

                # 直接调用 publish 也必须在任何 api 方法调用前拒绝。
                fake_api = FakeGitea()
                with self.assertRaises(SystemExit) as caught:
                    publish_release.publish(fake_api, bad_version, "body", {})
                self.assertIn("正式版本号必须", str(caught.exception))
                self.assertEqual(fake_api.calls, [])

    def test_requires_token_before_any_remote_write(self):
        self.write_five_assets()
        code, _ = self.run_publish(token=None)
        self.assertIn("GITEA_TOKEN", str(code))
        self.assertEqual(self.gitea.calls, [])

    def test_forwards_repo_root_into_signature_verification(self):
        self.write_five_assets()
        self.signature_ok.stop()
        with mock.patch.object(
            release_gate.subprocess,
            "run",
            return_value=subprocess.CompletedProcess(list(release_gate.VERIFY_RELEASE_TOOL), 0, stdout="", stderr=""),
        ) as run_mock:
            code, _ = self.run_publish()
        self.assertEqual(code, 0)
        self.assertTrue(run_mock.called)
        self.assertTrue(all(call.kwargs.get("cwd") == self.root for call in run_mock.call_args_list))
        self.assertTrue(
            all("-changelog" in call.args[0] for call in run_mock.call_args_list),
            "Python 调用 verifyrelease 必须传入 -changelog 派生说明路径",
        )

    def test_uploads_only_frozen_snapshot_bytes_even_if_disk_files_change_after_preflight(self):
        expected = self.write_five_assets()
        real_verify = release_gate.verify_release_signatures

        def verify_then_mutate_disk(*args, **kwargs):
            real_verify(*args, **kwargs)
            # 模拟预检完成后、远端建草稿/上传之前磁盘文件被并发替换。
            for name in expected:
                (self.release_dir / name).write_bytes(b"evil-swap-after-preflight")
            return None

        with mock.patch.object(release_gate, "verify_release_signatures", side_effect=verify_then_mutate_disk):
            code, _ = self.run_publish()
        self.assertEqual(code, 0)
        release = self.gitea.releases[TAG]
        for name, content in expected.items():
            self.assertEqual(self.gitea.data(release["id"], name), content, f"{name} 必须上传预检验过的快照字节")

    def test_rejects_any_missing_five_asset_before_remote_calls(self):
        for missing in (ARCHIVE, INSTALLER, INSTALLER_SIG, DESCRIPTOR, CHECKSUMS):
            with self.subTest(missing=missing):
                self.gitea = FakeGitea()
                for child in self.release_dir.iterdir():
                    child.unlink()
                self.write_five_assets()
                (self.release_dir / missing).unlink()
                code, _ = self.run_publish()
                self.assertNotEqual(code, 0)
                self.assertIn(missing, str(code))
                self.assertEqual(self.gitea.calls, [], "任一资产缺失时不得发起任何远端调用")

    def test_rejects_checksum_mismatch_via_real_go_verifyrelease_before_remote_calls(self):
        # SHA256SUMS 与签名规则的唯一 owner 是 Go verifyrelease；这里用真实 Go 子进程证明不符即零远端调用。
        self.write_five_assets()
        (self.release_dir / ARCHIVE).write_bytes(b"tampered-archive!!")
        self.signature_ok.stop()
        gitea = FakeGitea()
        real_verify = release_gate.verify_release_signatures

        def run_real_verify(release_dir, version, *, repo_root, changelog_path):
            return real_verify(release_dir, version, repo_root=publish_release.REPO_ROOT, changelog_path=changelog_path)

        env = dict(os.environ)
        env["GITEA_TOKEN"] = "token"
        with (
            mock.patch.dict(os.environ, env, clear=True),
            mock.patch.object(release_gate, "verify_release_signatures", side_effect=run_real_verify),
            contextlib.redirect_stdout(io.StringIO()),
        ):
            with self.assertRaises(SystemExit) as caught:
                publish_release.main(
                    ["--release-dir", str(self.release_dir), "--base-url", BASE_URL, "--repo", REPO],
                    repo_root=self.root,
                    client_factory=gitea.factory,
                )
        self.assertIn("SHA256SUMS", str(caught.exception))
        self.assertEqual(gitea.calls, [])

    def test_rejects_signature_failure_before_remote_calls(self):
        self.write_five_assets()
        self.signature_ok.stop()
        with mock.patch.object(
            release_gate,
            "verify_release_signatures",
            side_effect=SystemExit("发布签名验证失败：signature2 验签失败"),
        ):
            code, _ = self.run_publish()
        self.assertIn("signature2", str(code))
        self.assertEqual(self.gitea.calls, [])

    def test_rejects_when_go_gate_rejects_manifest_metadata_before_remote_calls(self):
        self.write_five_assets()
        self.signature_ok.stop()
        for reason in ("缺少 signature2", "version 不一致", "notes 与派生说明不一致"):
            self.gitea = FakeGitea()
            with mock.patch.object(
                release_gate,
                "verify_release_signatures",
                side_effect=SystemExit(f"发布签名验证失败：{reason}"),
            ):
                code, _ = self.run_publish()
            self.assertIn(reason, str(code))
            self.assertEqual(self.gitea.calls, [], "Go 门禁拒绝任何清单元数据时零远端调用")


class AtomicDraftPublishAndRecoveryTest(RepoFixture):
    """AC4 / AC5：draft 原子翻正、中途失败重试、禁止已转正静默换包。"""

    def setUp(self):
        super().setUp()
        self.signature_ok.start()
        self.addCleanup(self.signature_ok.stop)
        self.gitea = FakeGitea()

    def run_publish(self, token="token"):
        env = dict(os.environ)
        env.pop("GITEA_TOKEN", None)
        if token is not None:
            env["GITEA_TOKEN"] = token
        out = io.StringIO()
        with mock.patch.dict(os.environ, env, clear=True), contextlib.redirect_stdout(out):
            try:
                result = publish_release.main(
                    ["--release-dir", str(self.release_dir), "--base-url", BASE_URL, "--repo", REPO],
                    repo_root=self.root,
                    client_factory=self.gitea.factory,
                )
            except SystemExit as error:
                result = str(error)
            return result, out.getvalue()

    def test_fresh_publish_creates_draft_uploads_descriptor_last_verifies_then_single_patch(self):
        expected = self.write_five_assets()
        code, _ = self.run_publish()
        self.assertEqual(code, 0)

        release = self.gitea.releases[TAG]
        self.assertFalse(release["draft"])
        self.assertFalse(release["prerelease"])
        self.assertEqual(self.gitea.names(release["id"]), sorted(expected))
        for name, content in expected.items():
            self.assertEqual(self.gitea.data(release["id"], name), content)

        # 严格检查远端调用序列：tag/release 只读预查 → draft=True 建版 → 4 资产 → 最后传 update-windows-amd64.json → 读回全部 5 份核对 → 单次 PATCH 翻正。
        create_idx = self.gitea.calls.index(("create_release", TAG, True, False))
        self.assertLess(self.gitea.calls.index(("release_for_tag", TAG)), create_idx)
        self.assertLess(self.gitea.calls.index(("tag_exists", TAG)), create_idx)

        uploads = [c[1] for c in self.gitea.calls if c[0] == "upload_asset"]
        self.assertEqual(uploads, [ARCHIVE, INSTALLER, INSTALLER_SIG, CHECKSUMS, DESCRIPTOR])

        downloads = [c for c in self.gitea.calls if c[0] == "download_asset"]
        self.assertEqual(len(downloads), 5, "翻正前必须读回核对全部 5 份远端资产")

        patches = [c for c in self.gitea.calls if c[0] == "update_release"]
        self.assertEqual(patches, [("update_release", release["id"], False, False)])

        last_upload_idx = max(i for i, c in enumerate(self.gitea.calls) if c[0] == "upload_asset")
        first_download_idx = min(i for i, c in enumerate(self.gitea.calls) if c[0] == "download_asset")
        last_download_idx = max(i for i, c in enumerate(self.gitea.calls) if c[0] == "download_asset")
        patch_idx = self.gitea.calls.index(("update_release", release["id"], False, False))
        self.assertLess(last_upload_idx, first_download_idx)
        self.assertLess(last_download_idx, patch_idx, "所有 5 件资产的读回核对都必须早于唯一翻正 PATCH")

    def test_non_first_asset_readback_failure_refuses_to_flip_draft(self):
        for bad_name in (CHECKSUMS, DESCRIPTOR):
            with self.subTest(bad_name=bad_name):
                self.gitea = FakeGitea()
                self.write_five_assets()
                self.gitea.corrupt_download_filename = bad_name
                code, _ = self.run_publish()
                self.assertNotEqual(code, 0)
                release = self.gitea.releases[TAG]
                self.assertTrue(release["draft"], "非首件资产读回失败时草稿也绝不能翻正")
                self.assertEqual([c for c in self.gitea.calls if c[0] == "update_release"], [])

    def test_corrupted_remote_readback_refuses_to_publish_and_keeps_draft(self):
        self.write_five_assets()
        self.gitea.corrupt_download_filename = ARCHIVE
        code, _ = self.run_publish()
        self.assertNotEqual(code, 0)
        self.assertIn(ARCHIVE, str(code))
        release = self.gitea.releases[TAG]
        self.assertTrue(release["draft"], "远端读回校验失败时必须留在 draft，绝不翻正")
        self.assertEqual([c for c in self.gitea.calls if c[0] == "update_release"], [])

    def test_retry_after_mid_upload_failure_removes_old_descriptor_first_and_finishes_atomically(self):
        expected = self.write_five_assets()
        # 第一次上传在 SHA256SUMS 处失败：远端留下 draft=True 与部分已传资产。
        self.gitea.fail_upload_filename = CHECKSUMS
        first_code, _ = self.run_publish()
        self.assertNotEqual(first_code, 0)
        release = self.gitea.releases[TAG]
        self.assertTrue(release["draft"], "中途失败必须停留在 draft")
        # 即使草稿上已有旧 update-windows-amd64.json，重试也必须先撤下它再替换其余资产。
        self.gitea.upload_asset(release["id"], DESCRIPTOR, b'{"stale":true}')

        self.gitea.fail_upload_filename = None
        self.gitea.calls.clear()
        second_code, _ = self.run_publish()
        self.assertEqual(second_code, 0)

        self.assertEqual(len(self.gitea.releases), 1, "重试必须复用原草稿，绝不新建第二个 Release")
        self.assertNotIn(("create_release", TAG, mock.ANY, mock.ANY), self.gitea.calls)
        self.assertFalse(self.gitea.releases[TAG]["draft"])
        self.assertFalse(self.gitea.releases[TAG]["prerelease"])
        self.assertEqual(self.gitea.names(release["id"]), sorted(expected))
        for name, content in expected.items():
            self.assertEqual(self.gitea.data(release["id"], name), content)

        # 确认第一个写操作是删除旧 update-windows-amd64.json，最后一次上传是新 update-windows-amd64.json，最后单次 PATCH 翻正。
        writes = self.gitea.write_calls()
        self.assertEqual(writes[0], ("delete_asset", release["id"], DESCRIPTOR))
        uploads = [c[1] for c in writes if c[0] == "upload_asset"]
        self.assertEqual(uploads, [ARCHIVE, INSTALLER, INSTALLER_SIG, CHECKSUMS, DESCRIPTOR])
        self.assertEqual(writes[-1], ("update_release", release["id"], False, False))

    def test_refuses_to_silently_repack_already_published_release(self):
        self.write_five_assets()
        self.gitea.releases[TAG] = {
            "id": 9,
            "tag_name": TAG,
            "name": VERSION,
            "body": "published",
            "draft": False,
            "prerelease": False,
        }
        self.gitea.tags.add(TAG)
        self.gitea.assets[9] = {}
        code, _ = self.run_publish()
        self.assertNotEqual(code, 0)
        self.assertIn("prerelease", str(code))
        self.assertIn("draft", str(code))
        self.assertEqual(self.gitea.write_calls(), [], "已转正的正式发行绝不能静默换包或删除附件")

    def test_refuses_retracted_draft_with_existing_tag_zero_writes(self):
        # 曾公开（tag 已存在）后被人工改回 draft=true：draft=true 不能证明从未发布，必须拒写。
        self.write_five_assets()
        self.gitea.releases[TAG] = {
            "id": 12,
            "tag_name": TAG,
            "name": VERSION,
            "body": "was published once",
            "draft": True,
            "prerelease": False,
        }
        self.gitea.tags.add(TAG)
        self.gitea.assets[12] = {}
        code, _ = self.run_publish()
        self.assertNotEqual(code, 0)
        self.assertIn(TAG, str(code))
        self.assertEqual(self.gitea.write_calls(), [], "已存在 tag 的草稿（撤回版）零远端写操作")

    def test_refuses_existing_tag_without_release_zero_writes(self):
        # 远端已有 tag 但没有 release：不得静默在既有 tag 上创建发布。
        self.write_five_assets()
        self.gitea.tags.add(TAG)
        code, _ = self.run_publish()
        self.assertNotEqual(code, 0)
        self.assertIn(TAG, str(code))
        self.assertEqual(self.gitea.write_calls(), [])

    def test_refuses_when_tag_existence_cannot_be_confirmed_zero_writes(self):
        self.write_five_assets()
        self.gitea.fail_tag_query = True
        code, _ = self.run_publish()
        self.assertNotEqual(code, 0)
        self.assertEqual(self.gitea.write_calls(), [], "tag 状态查询 API 异常（非明确 404）时零远端写操作")

    def test_refuses_existing_release_without_boolean_draft_true(self):
        self.write_five_assets()
        self.gitea.releases[TAG] = {
            "id": 13,
            "tag_name": TAG,
            "name": VERSION,
            "body": "unknown state",
        }
        self.gitea.assets[13] = {}
        code, _ = self.run_publish()
        self.assertNotEqual(code, 0)
        self.assertEqual(self.gitea.write_calls(), [], "draft 字段缺失/非 True 时状态不明零写")


class DefaultReleaseDirTest(RepoFixture):
    """#246：--release-dir 的默认值就是正式构建的输出目录 build/windows-amd64。"""

    def setUp(self):
        super().setUp()
        self.signature_ok.start()
        self.addCleanup(self.signature_ok.stop)
        self.gitea = FakeGitea()
        self.build_dir = self.root / "build" / "windows-amd64"

    def run_default_publish(self):
        env = dict(os.environ)
        env["GITEA_TOKEN"] = "token"
        out = io.StringIO()
        with mock.patch.dict(os.environ, env, clear=True), contextlib.redirect_stdout(out):
            try:
                return publish_release.main(
                    ["--base-url", BASE_URL, "--repo", REPO],
                    repo_root=self.root,
                    client_factory=self.gitea.factory,
                )
            except SystemExit as error:
                return str(error)

    def test_default_release_dir_is_the_build_output(self):
        self.assertEqual(publish_release.RELEASE_BUILD_DIR, Path("build") / "windows-amd64")
        self.assertNotEqual(publish_release.RELEASE_BUILD_DIR, Path("release"))
        self.assertNotEqual(publish_release.RELEASE_BUILD_DIR, Path("build") / "debug" / "windows-amd64")

    def test_publishes_from_build_output_despite_a_stale_release_dir(self):
        expected = self.write_five_assets(target_dir=self.build_dir)
        (self.release_dir / "kacha-setup-1.4.0-amd64.exe").write_bytes(b"stale installer")
        self.assertEqual(self.run_default_publish(), 0)
        release = self.gitea.releases[TAG]
        self.assertEqual(self.gitea.names(release["id"]), sorted(expected))


class PublishProcessLockTest(RepoFixture):
    """AC5 / Standards：同一 (origin, repo, tag) 的本机跨进程发布排他锁。"""

    _CHILD_HOLDER_CODE = "\n".join([
        "import sys",
        "from pathlib import Path",
        "sys.path.insert(0, sys.argv[1])",
        "import publish_release",
        "origin, repo, version, lock_dir = sys.argv[2], sys.argv[3], sys.argv[4], Path(sys.argv[5])",
        "snapshot = {'archive.bin': b'x', publish_release.DESCRIPTOR: b'desc'}",
        "class BlockingApi:",
        "    def release_for_tag(self, tag):",
        "        print('ENTERED', flush=True)",
        "        sys.stdin.readline()",
        "        return None",
        "    def tag_exists(self, tag):",
        "        return False",
        "    def create_release(self, tag, name, body, *, draft=True, prerelease=False):",
        "        return {'id': 101}",
        "    def upload_asset(self, release_id, filename, data):",
        "        pass",
        "    def list_assets(self, release_id):",
        "        return [{'name': n, 'browser_download_url': 'http://stub/' + n} for n in snapshot]",
        "    def download_asset(self, url):",
        "        return snapshot[url.rsplit('/', 1)[-1]]",
        "    def update_release(self, release_id, name, body, *, draft=None, prerelease=None):",
        "        pass",
        "publish_release.publish(",
        "    BlockingApi(), version, 'body', snapshot,",
        "    lock_scope=(origin, repo), lock_dir=lock_dir,",
        ")",
        "print('FINISHED', flush=True)",
    ])

    def setUp(self):
        super().setUp()
        self.signature_ok.start()
        self.addCleanup(self.signature_ok.stop)
        self.lock_dir = self.root / "locks"

    @staticmethod
    def _readline_timeout(stream, timeout: float = 20.0) -> str:
        lines: list[str] = []

        def read():
            lines.append(stream.readline())

        reader = threading.Thread(target=read, daemon=True)
        reader.start()
        reader.join(timeout)
        if reader.is_alive() or not lines:
            raise AssertionError("子进程未在预期时间内输出 ENTERED")
        return lines[0]

    def _start_child_holding_publish(self, version: str = VERSION) -> subprocess.Popen:
        pkg_dir = str(Path(publish_release.__file__).resolve().parent)
        proc = subprocess.Popen(
            [
                sys.executable,
                "-c",
                self._CHILD_HOLDER_CODE,
                pkg_dir,
                BASE_URL,
                REPO,
                version,
                str(self.lock_dir),
            ],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
        )

        def cleanup():
            if proc.poll() is None:
                try:
                    if proc.stdin is not None:
                        proc.stdin.write("abort\n")
                        proc.stdin.flush()
                except (OSError, ValueError):
                    pass
                try:
                    proc.wait(timeout=15)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait(timeout=10)
            for stream in (proc.stdin, proc.stdout, proc.stderr):
                if stream is not None:
                    stream.close()

        self.addCleanup(cleanup)
        first = self._readline_timeout(proc.stdout)
        if first.strip() != "ENTERED":
            detail = proc.stderr.read() if proc.stderr else ""
            raise AssertionError(f"子进程未进入持锁发布：{first!r} stderr={detail}")
        return proc

    def _release_child(self, proc: subprocess.Popen) -> str:
        assert proc.stdin is not None and proc.stdout is not None
        proc.stdin.write("release\n")
        proc.stdin.flush()
        rest = proc.stdout.read()
        self.assertEqual(proc.wait(timeout=20), 0, f"子进程持锁发布应正常完成，剩余输出：{rest}")
        self.assertIn("FINISHED", rest)
        return rest

    def run_main_with_gitea(self, gitea: FakeGitea):
        env = dict(os.environ)
        env["GITEA_TOKEN"] = "token"
        with (
            mock.patch.dict(os.environ, env, clear=True),
            contextlib.redirect_stdout(io.StringIO()),
        ):
            try:
                return publish_release.main(
                    ["--release-dir", str(self.release_dir), "--base-url", BASE_URL, "--repo", REPO],
                    repo_root=self.root,
                    client_factory=gitea.factory,
                    lock_dir=self.lock_dir,
                )
            except SystemExit as error:
                return str(error)

    def test_cross_process_lock_blocks_same_tag_with_zero_remote_calls(self):
        self.write_five_assets()
        child = self._start_child_holding_publish()

        # 1. 主进程直接调用 publish 同一 (origin, repo, tag)：在首次远端 API 调用前失败。
        direct_api = FakeGitea()
        with self.assertRaises(SystemExit) as direct_err:
            publish_release.publish(
                direct_api,
                VERSION,
                "body",
                {DESCRIPTOR: b"desc", ARCHIVE: b"archive"},
                lock_scope=(BASE_URL, REPO),
                lock_dir=self.lock_dir,
            )
        self.assertIn("发布进程", str(direct_err.exception))
        self.assertEqual(direct_api.calls, [], "锁冲突时直接 publish 必须零远端 API 调用")

        # 2. 主进程经 publish_release.main 发布同一 (origin, repo, tag)：零远端读/写请求失败退出。
        main_gitea = FakeGitea()
        main_result = self.run_main_with_gitea(main_gitea)
        self.assertNotEqual(main_result, 0)
        self.assertIn("发布进程", str(main_result))
        remote_calls = [c for c in main_gitea.calls if c[0] != "factory"]
        self.assertEqual(remote_calls, [], f"锁冲突时 main 必须零远端请求，实际：{remote_calls}")

        # 3. 子进程仍持有 v1.5.0 锁时，发布不同 tag 不受阻塞。
        other_tag_api = FakeGitea()
        publish_release.publish(
            other_tag_api,
            "1.5.1",
            "body",
            {DESCRIPTOR: b"desc-151", ARCHIVE: b"archive-151"},
            lock_scope=(BASE_URL, REPO),
            lock_dir=self.lock_dir,
        )
        self.assertIn("v1.5.1", other_tag_api.releases)
        self.assertFalse(other_tag_api.releases["v1.5.1"]["draft"])

        # 4. 子进程释放锁后，同一标签可正常再次获取并发布成功。
        self._release_child(child)
        after_gitea = FakeGitea()
        self.assertEqual(self.run_main_with_gitea(after_gitea), 0)
        self.assertFalse(after_gitea.releases[TAG]["draft"])

    def test_in_process_lock_rejects_reentry_and_normalizes_scope(self):
        key1 = publish_release.publish_lock_key("HTTP://GITEA.TEST/api", "QinYuanJ/Kacha-CD/", TAG)
        key2 = publish_release.publish_lock_key("http://gitea.test", "qinyuanj/kacha-cd", TAG)
        self.assertEqual(key1, key2, "origin 大小写与 repo 前后斜杠/大小写差异应规范化为同一锁键")
        with publish_release.acquire_publish_lock(key1, lock_dir=self.lock_dir) as lock_path:
            self.assertTrue(lock_path.is_file())
            self.assertEqual(lock_path.parent, self.lock_dir)
            self.assertTrue(lock_path.name.startswith("kacha-publish-"))
            with self.assertRaises(SystemExit):
                with publish_release.acquire_publish_lock(key2, lock_dir=self.lock_dir):
                    pass
        # 退出上下文后同键可立即重入。
        with publish_release.acquire_publish_lock(key2, lock_dir=self.lock_dir):
            pass

    def test_concurrent_publish_during_promotion_never_deletes_promoted_assets(self):
        expected = self.write_five_assets()
        # 预置从未公开的草稿（含旧描述附件），走「重试草稿」分支会触发 delete_asset 替换。
        gitea = FakeGitea()
        gitea.releases[TAG] = {
            "id": 50,
            "tag_name": TAG,
            "name": VERSION,
            "body": "old draft",
            "draft": True,
            "prerelease": False,
        }
        gitea.assets[50] = {
            901: {"id": 901, "name": DESCRIPTOR, "browser_download_url": "http://gitea.test/old-desc"},
        }
        gitea.blobs["http://gitea.test/old-desc"] = b'{"stale":true}'

        original_update = gitea.update_release
        inner_errors: list[str] = []
        inner_remote_calls: list[tuple] = []

        def update_with_concurrent_attempt(release_id, name, body, *, draft=None, prerelease=None):
            # 外层即将翻正但尚未翻正窗口内，另一同键发布并发进入：必须立即被拒且零远端调用。
            before = len(gitea.calls)
            try:
                publish_release.publish(
                    gitea,
                    VERSION,
                    "concurrent-body",
                    expected,
                    lock_scope=(BASE_URL, REPO),
                    lock_dir=self.lock_dir,
                )
            except SystemExit as error:
                inner_errors.append(str(error))
            inner_remote_calls.extend(gitea.calls[before:])
            return original_update(release_id, name, body, draft=draft, prerelease=prerelease)

        gitea.update_release = update_with_concurrent_attempt
        code = self.run_main_with_gitea(gitea)
        self.assertEqual(code, 0)
        self.assertTrue(inner_errors, "外层持锁期间内层同键 publish 必须被锁拒绝")
        self.assertEqual(inner_remote_calls, [], "被拒的内层并发 publish 不得产生任何远端读/写调用")

        release = gitea.releases[TAG]
        self.assertFalse(release["draft"])
        self.assertEqual(gitea.names(release["id"]), sorted(expected))
        for name, content in expected.items():
            self.assertEqual(gitea.data(release["id"], name), content)

        # 已翻正后再次尝试发布：拒绝且绝不删除已翻正附件。
        gitea.calls.clear()
        after_code = self.run_main_with_gitea(gitea)
        self.assertNotEqual(after_code, 0)
        self.assertEqual([c for c in gitea.calls if c[0] == "delete_asset"], [])
        self.assertEqual(gitea.names(release["id"]), sorted(expected))
        for name, content in expected.items():
            self.assertEqual(gitea.data(release["id"], name), content)


class GiteaClientTransportAndTagTest(unittest.TestCase):
    """纯本地 HTTP 桩验证 GiteaClient 的 Gitea 28.4.0 行为、直连、防重定向凭据泄漏策略。"""

    SYNTHETIC_TOKEN = "synthetic-test-token-not-real"

    def start_server(self, handler_cls):
        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler_cls)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(server.server_close)
        self.addCleanup(thread.join, 5)
        self.addCleanup(server.shutdown)
        return server, f"http://127.0.0.1:{server.server_port}"

    def test_release_for_tag_404_returns_none_without_draft_listing_fallback_and_tag_exists(self):
        seen_paths: list[str] = []

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, format, *args):  # noqa: A002
                pass

            def do_GET(self):  # noqa: N802
                parsed = urlsplit(self.path)
                seen_paths.append(parsed.path)
                if parsed.path == f"/api/v1/repos/{REPO}/releases/tags/{TAG}":
                    self.send_response(404)
                    self.end_headers()
                    self.wfile.write(b'{"message":"release does not exist"}')
                    return
                if parsed.path == f"/api/v1/repos/{REPO}/tags/{TAG}":
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.end_headers()
                    self.wfile.write(json.dumps({"name": TAG}).encode("utf-8"))
                    return
                if parsed.path == f"/api/v1/repos/{REPO}/tags/v1.9.9":
                    self.send_response(404)
                    self.end_headers()
                    return
                self.send_response(500)
                self.end_headers()

        server, base = self.start_server(Handler)
        client = publish_release.GiteaClient(base, self.SYNTHETIC_TOKEN, REPO)
        self.assertIsNone(client.release_for_tag(TAG))
        self.assertEqual(seen_paths, [f"/api/v1/repos/{REPO}/releases/tags/{TAG}"], "404 后不得自行分页拉取草稿列表")
        self.assertTrue(client.tag_exists(TAG))
        self.assertFalse(client.tag_exists("v1.9.9"))
        with self.assertRaises(publish_release.GiteaError):
            client.tag_exists("v5.0.0")

    def test_release_for_tag_and_tag_exists_reject_non_200_2xx_and_malformed_bodies(self):
        # 仅允许 HTTP 200（合法 JSON 对象且标识一致）或明确 HTTP 404；
        # 204/201 等其他 2xx、空体、非 JSON、非 dict、缺字段或名称不匹配均必须抛 GiteaError。
        responses: dict[str, tuple[int, bytes]] = {
            f"/api/v1/repos/{REPO}/releases/tags/v2.0.4": (204, b""),
            f"/api/v1/repos/{REPO}/releases/tags/v2.0.1": (
                201,
                json.dumps({"id": 1, "tag_name": "v2.0.1", "draft": True}).encode("utf-8"),
            ),
            f"/api/v1/repos/{REPO}/releases/tags/v2.1.0": (200, b""),
            f"/api/v1/repos/{REPO}/releases/tags/v2.1.1": (200, b"<html>login</html>"),
            f"/api/v1/repos/{REPO}/releases/tags/v2.1.2": (200, b"[]"),
            f"/api/v1/repos/{REPO}/releases/tags/v2.1.3": (200, b"{}"),
            f"/api/v1/repos/{REPO}/releases/tags/v2.1.4": (
                200,
                json.dumps({"id": 1, "tag_name": "v9.9.9", "draft": True}).encode("utf-8"),
            ),
            f"/api/v1/repos/{REPO}/releases/tags/v2.1.5": (
                200,
                json.dumps({"id": 1, "tag_name": "v2.1.5"}).encode("utf-8"),
            ),
            f"/api/v1/repos/{REPO}/releases/tags/v2.1.6": (
                200,
                json.dumps({"tag_name": "v2.1.6", "draft": True}).encode("utf-8"),
            ),
            f"/api/v1/repos/{REPO}/releases/tags/v2.1.7": (
                200,
                json.dumps({"id": 0, "tag_name": "v2.1.7", "draft": True}).encode("utf-8"),
            ),
            f"/api/v1/repos/{REPO}/tags/v2.0.4": (204, b""),
            f"/api/v1/repos/{REPO}/tags/v2.0.1": (201, json.dumps({"name": "v2.0.1"}).encode("utf-8")),
            f"/api/v1/repos/{REPO}/tags/v2.1.0": (200, b""),
            f"/api/v1/repos/{REPO}/tags/v2.1.1": (200, b"<html>login</html>"),
            f"/api/v1/repos/{REPO}/tags/v2.1.2": (200, b"[]"),
            f"/api/v1/repos/{REPO}/tags/v2.1.3": (200, b"{}"),
            f"/api/v1/repos/{REPO}/tags/v2.1.4": (200, json.dumps({"name": "v9.9.9"}).encode("utf-8")),
        }

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, format, *args):  # noqa: A002
                pass

            def do_GET(self):  # noqa: N802
                path = urlsplit(self.path).path
                status, body = responses[path]
                self.send_response(status)
                if body:
                    self.send_header("Content-Type", "application/json")
                self.end_headers()
                if body:
                    self.wfile.write(body)

        _, base = self.start_server(Handler)
        client = publish_release.GiteaClient(base, self.SYNTHETIC_TOKEN, REPO)

        for tag in ("v2.0.4", "v2.0.1", "v2.1.0", "v2.1.1", "v2.1.2", "v2.1.3", "v2.1.4", "v2.1.5", "v2.1.6", "v2.1.7"):
            with self.subTest(method="release_for_tag", tag=tag), self.assertRaises(publish_release.GiteaError):
                client.release_for_tag(tag)

        for tag in ("v2.0.4", "v2.0.1", "v2.1.0", "v2.1.1", "v2.1.2", "v2.1.3", "v2.1.4"):
            with self.subTest(method="tag_exists", tag=tag), self.assertRaises(publish_release.GiteaError):
                client.tag_exists(tag)

    def test_main_aborts_with_zero_writes_when_gitea_tag_or_release_returns_204(self):
        # 端到端回归：release_for_tag 或 tag_exists 遇 204 绝不能被误判后发起 create_release。
        release_path = f"/api/v1/repos/{REPO}/releases/tags/{TAG}"
        tag_path = f"/api/v1/repos/{REPO}/tags/{TAG}"
        draft_release_body = json.dumps({"id": 11, "tag_name": TAG, "draft": True}).encode("utf-8")
        cases = {
            "release_204": ((204, b""), (200, draft_release_body), [release_path]),
            "tag_204_no_release": ((404, b""), (204, b""), [release_path, tag_path]),
            "existing_draft_tag_204": (
                (200, draft_release_body),
                (204, b""),
                [release_path, tag_path],
            ),
            "release_duplicate_draft_key": (
                (200, b'{"id":11,"tag_name":"v1.5.0","draft":false,"draft":true}'),
                (404, b""),
                [release_path],
            ),
            "existing_draft_tag_nan_constant": (
                (200, draft_release_body),
                (200, b'{"name":"v1.5.0","extra":NaN}'),
                [release_path, tag_path],
            ),
            "existing_draft_tag_duplicate_key": (
                (200, draft_release_body),
                (200, b'{"name":"v1.5.0","name":"v1.5.0"}'),
                [release_path, tag_path],
            ),
        }
        for mode, (release_resp, tag_resp, expected_gets) in cases.items():
            with self.subTest(mode=mode):
                requests_seen: list[tuple[str, str]] = []

                class Handler(http.server.BaseHTTPRequestHandler):
                    def log_message(self, format, *args):  # noqa: A002
                        pass

                    def do_GET(self):  # noqa: N802
                        path = urlsplit(self.path).path
                        requests_seen.append(("GET", path))
                        if path in (release_path, tag_path):
                            status, body = release_resp if path == release_path else tag_resp
                            self.send_response(status)
                            if body:
                                self.send_header("Content-Type", "application/json")
                                self.send_header("Content-Length", str(len(body)))
                            self.end_headers()
                            if body:
                                self.wfile.write(body)
                            return
                        self.send_response(500)
                        self.end_headers()

                    def do_POST(self):  # noqa: N802
                        requests_seen.append(("POST", urlsplit(self.path).path))
                        self.send_response(500)
                        self.end_headers()

                    def do_DELETE(self):  # noqa: N802
                        requests_seen.append(("DELETE", urlsplit(self.path).path))
                        self.send_response(500)
                        self.end_headers()

                    def do_PATCH(self):  # noqa: N802
                        requests_seen.append(("PATCH", urlsplit(self.path).path))
                        self.send_response(500)
                        self.end_headers()

                    def do_PUT(self):  # noqa: N802
                        requests_seen.append(("PUT", urlsplit(self.path).path))
                        self.send_response(500)
                        self.end_headers()

                _, base = self.start_server(Handler)
                with tempfile.TemporaryDirectory() as tmp:
                    root = Path(tmp)
                    release_dir = root / "release"
                    release_dir.mkdir()
                    (root / "mygo.config.ts").write_text(
                        'export default {\n  version: "1.5.0",\n};\n', encoding="utf-8"
                    )
                    changelog = root / "docs" / "release"
                    changelog.mkdir(parents=True)
                    (changelog / "changelog.md").write_text("# 1.5.0\n\n## 改进\n\n- 一条。\n", encoding="utf-8")
                    files = four_assets()
                    for name, data in files.items():
                        (release_dir / name).write_bytes(data)
                    (release_dir / CHECKSUMS).write_bytes(format_checksums(files))

                    env = dict(os.environ)
                    env["GITEA_TOKEN"] = self.SYNTHETIC_TOKEN
                    with (
                        mock.patch.dict(os.environ, env, clear=True),
                        mock.patch.object(release_gate, "verify_release_signatures", lambda *a, **k: None),
                        contextlib.redirect_stdout(io.StringIO()),
                    ):
                        with self.assertRaises(SystemExit) as caught:
                            publish_release.main(
                                ["--release-dir", str(release_dir), "--base-url", base, "--repo", REPO],
                                repo_root=root,
                            )
                self.assertIn("状态不明", str(caught.exception))
                if "204" in mode:
                    self.assertIn("204", str(caught.exception))
                actual_gets = [path for method, path in requests_seen if method == "GET"]
                self.assertEqual(actual_gets, expected_gets, f"{mode} 的精确 GET 查询序列不符")
                writes = [entry for entry in requests_seen if entry[0] != "GET"]
                self.assertEqual(writes, [], f"{mode} 绝不能发起 POST/DELETE/PATCH/PUT 任何写请求")

    def test_status_queries_reject_duplicate_keys_and_non_finite_json_constants(self):
        # 顶层与任意嵌套对象的重复键、NaN / Infinity / -Infinity 都必须视为状态不明并抛 GiteaError。
        release_bad = [
            b'{"id":1,"tag_name":"v1.5.0","draft":false,"draft":true}',
            b'{"id":1,"tag_name":"v1.5.0","draft":true,"meta":{"k":1,"k":2}}',
            b'{"id":1,"tag_name":"v1.5.0","draft":true,"score":NaN}',
            b'{"id":1,"tag_name":"v1.5.0","draft":true,"score":Infinity}',
            b'{"id":1,"tag_name":"v1.5.0","draft":true,"score":-Infinity}',
        ]
        tag_bad = [
            b'{"name":"v1.5.0","name":"v1.5.0"}',
            b'{"name":"v1.5.0","meta":{"k":1,"k":2}}',
            b'{"name":"v1.5.0","score":NaN}',
            b'{"name":"v1.5.0","score":Infinity}',
            b'{"name":"v1.5.0","score":-Infinity}',
        ]
        payloads = release_bad + tag_bad
        seen: list[str] = []

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, format, *args):  # noqa: A002
                pass

            def do_GET(self):  # noqa: N802
                path = urlsplit(self.path).path
                seen.append(path)
                body = payloads.pop(0)
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

        _, base = self.start_server(Handler)
        client = publish_release.GiteaClient(base, self.SYNTHETIC_TOKEN, REPO)
        for index in range(len(release_bad)):
            with self.subTest(method="release_for_tag", index=index), self.assertRaises(publish_release.GiteaError) as caught:
                client.release_for_tag(TAG)
            self.assertIn("状态不明", str(caught.exception))
        for index in range(len(tag_bad)):
            with self.subTest(method="tag_exists", index=index), self.assertRaises(publish_release.GiteaError) as caught:
                client.tag_exists(TAG)
            self.assertIn("状态不明", str(caught.exception))
        self.assertEqual(
            seen,
            [f"/api/v1/repos/{REPO}/releases/tags/{TAG}"] * len(release_bad)
            + [f"/api/v1/repos/{REPO}/tags/{TAG}"] * len(tag_bad),
        )

    def test_create_release_and_list_assets_reject_malformed_response_shapes(self):
        create_bodies = [
            b"[]",
            b"null",
            b"{}",
            b'{"id":0}',
            b'{"id":-3}',
            b'{"id":true}',
            b'{"id":"9"}',
            b'{"id":9.5}',
        ]
        list_bodies = [
            b"{}",
            b"null",
            b'"not-a-list"',
            b"[1]",
            b"[null]",
            b'["asset"]',
            b'[{"name":"ok","id":1}, 2]',
        ]
        next_body: list[bytes] = [b""]

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, format, *args):  # noqa: A002
                pass

            def _reply(self):  # noqa: N802
                length = int(self.headers.get("Content-Length", "0") or "0")
                if length > 0:
                    self.rfile.read(length)
                body = next_body[0]
                self.send_response(201 if self.command == "POST" else 200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            do_POST = _reply  # noqa: N815
            do_GET = _reply  # noqa: N815

        _, base = self.start_server(Handler)
        client = publish_release.GiteaClient(base, self.SYNTHETIC_TOKEN, REPO)
        for index, body in enumerate(create_bodies):
            next_body[0] = body
            with self.subTest(method="create_release", index=index), self.assertRaises(publish_release.GiteaError):
                client.create_release(TAG, VERSION, "body")
        next_body[0] = b'{"id":9,"tag_name":"v1.5.0","draft":true}'
        self.assertEqual(client.create_release(TAG, VERSION, "body")["id"], 9)

        for index, body in enumerate(list_bodies):
            next_body[0] = body
            with self.subTest(method="list_assets", index=index), self.assertRaises(publish_release.GiteaError):
                client.list_assets(7)
        next_body[0] = b'[{"name":"ok","id":3}]'
        self.assertEqual(client.list_assets(7), [{"name": "ok", "id": 3}])

    def test_api_requests_refuse_same_origin_and_cross_origin_redirects(self):
        hits_b: list[str] = []
        paths_a: list[str] = []

        class ServerB(http.server.BaseHTTPRequestHandler):
            def log_message(self, format, *args):  # noqa: A002
                pass

            def do_GET(self):  # noqa: N802
                hits_b.append(self.path)
                self.send_response(200)
                self.end_headers()
                self.wfile.write(b"{}")

        _, base_b = self.start_server(ServerB)

        class ServerA(http.server.BaseHTTPRequestHandler):
            def log_message(self, format, *args):  # noqa: A002
                pass

            def do_GET(self):  # noqa: N802
                path = urlsplit(self.path).path
                paths_a.append(path)
                if path == f"/api/v1/repos/{REPO}/tags/{TAG}":
                    # tag_exists（精确路径 .../tags/v1.5.0）跳到跨源 B
                    target = f"{base_b}/stolen"
                elif path == f"/api/v1/repos/{REPO}/releases/tags/{TAG}":
                    # release_for_tag（精确路径 .../releases/tags/v1.5.0）跳到同源 /other-release
                    target = f"/api/v1/repos/{REPO}/other-release"
                else:
                    # 跳转目标若被错误跟随会拿到 200 而非 302/404，由下方路径记录断言直接抓出。
                    self.send_response(200)
                    self.end_headers()
                    self.wfile.write(b"{}")
                    return
                self.send_response(302)
                self.send_header("Location", target)
                self.end_headers()

        _, base_a = self.start_server(ServerA)
        client = publish_release.GiteaClient(base_a, self.SYNTHETIC_TOKEN, REPO)
        with self.assertRaises(publish_release.GiteaError):
            client.release_for_tag(TAG)
        with self.assertRaises(publish_release.GiteaError):
            client.tag_exists(TAG)
        self.assertIn(f"/api/v1/repos/{REPO}/releases/tags/{TAG}", paths_a, "必须实际走到 release_for_tag 的同源跳转分支")
        self.assertIn(f"/api/v1/repos/{REPO}/tags/{TAG}", paths_a, "必须实际走到 tag_exists 的跨源跳转分支")
        self.assertEqual(hits_b, [], "跨源重定向绝不能把 API 请求或凭据带过去")
        self.assertNotIn(
            f"/api/v1/repos/{REPO}/other-release",
            paths_a,
            "同源 API 跳转目标也绝不能收到请求",
        )

    def test_download_asset_sends_token_only_initially_and_never_on_redirect(self):
        seen: dict[str, str | None] = {}

        class ServerB(http.server.BaseHTTPRequestHandler):
            def log_message(self, format, *args):  # noqa: A002
                pass

            def do_GET(self):  # noqa: N802
                seen["B:" + self.path] = self.headers.get("Authorization")
                self.send_response(200)
                self.end_headers()
                self.wfile.write(b"blob-bytes")

        _, base_b = self.start_server(ServerB)

        class ServerA(http.server.BaseHTTPRequestHandler):
            def log_message(self, format, *args):  # noqa: A002
                pass

            def do_GET(self):  # noqa: N802
                seen["A:" + self.path] = self.headers.get("Authorization")
                if self.path == "/redir-blob":
                    self.send_response(302)
                    self.send_header("Location", f"{base_b}/object.bin")
                    self.end_headers()
                    return
                if self.path == "/redir-file":
                    self.send_response(302)
                    self.send_header("Location", "file:///etc/passwd")
                    self.end_headers()
                    return
                self.send_response(200)
                self.end_headers()
                self.wfile.write(b"direct-blob")

        _, base_a = self.start_server(ServerA)
        client = publish_release.GiteaClient(base_a, self.SYNTHETIC_TOKEN, REPO)

        # 同源首跳带凭据，跨源跳转后绝不携带凭据。
        self.assertEqual(client.download_asset(f"{base_a}/redir-blob"), b"blob-bytes")
        self.assertEqual(seen["A:/redir-blob"], f"token {self.SYNTHETIC_TOKEN}")
        self.assertIsNone(seen["B:/object.bin"])

        # 非 http/https 重定向目标拒绝跟随。
        with self.assertRaises(publish_release.GiteaError):
            client.download_asset(f"{base_a}/redir-file")

        # 起始就是跨源地址时不发送 token。
        self.assertEqual(client.download_asset(f"{base_b}/direct-blob"), b"blob-bytes")
        self.assertIsNone(seen["B:/direct-blob"])

    def test_gitea_client_bypasses_environment_proxy_directly(self):
        proxy_hits: list[str] = []

        class ProxyServer(http.server.BaseHTTPRequestHandler):
            def log_message(self, format, *args):  # noqa: A002
                pass

            def do_GET(self):  # noqa: N802
                proxy_hits.append(self.path)
                self.send_response(502)
                self.end_headers()

        _, proxy_base = self.start_server(ProxyServer)

        class Origin(http.server.BaseHTTPRequestHandler):
            def log_message(self, format, *args):  # noqa: A002
                pass

            def do_GET(self):  # noqa: N802
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(json.dumps({"id": 7, "tag_name": TAG, "draft": True}).encode("utf-8"))

        _, origin_base = self.start_server(Origin)
        proxy_port = proxy_base.rsplit(":", 1)[1]
        env = {
            "HTTP_PROXY": f"http://127.0.0.1:{proxy_port}",
            "http_proxy": f"http://127.0.0.1:{proxy_port}",
            "NO_PROXY": "",
            "no_proxy": "",
        }
        # 在构造 opener / GiteaClient 之前就设置代理环境变量，确保 opener 构建时即不采纳环境代理。
        with mock.patch.dict(os.environ, env, clear=False):
            client = publish_release.GiteaClient(origin_base, self.SYNTHETIC_TOKEN, REPO)
            found = client.release_for_tag(TAG)
        self.assertIsNotNone(found)
        self.assertEqual(found["id"], 7)
        self.assertEqual(proxy_hits, [], "发布 HTTP 客户端必须直连，不走环境代理")


@unittest.skipUnless(shutil.which("go"), "需要 Go 工具链才能跑真实双验签")
class BuiltInKeyGateTest(RepoFixture):
    """AC3 / AC4 端到端：真实调用 Go verifyrelease 验证五件套，独立篡改任一签名均在零远端调用前拒绝。"""

    @staticmethod
    def _generate_test_signatures_and_overlay_binary(tmp_dir: Path) -> tuple[Path, dict[str, str]]:
        """用纯临时 Go 程序生成随机 Ed25519 测试密钥对并签发合法/独立篡改签名，
        再用 `go build -overlay` 仅替换测试进程内的 publisher_key.txt 编译临时 verifyrelease 可执行文件。
        全程不触碰真实私钥、不改动工作区任何文件、无网络请求。
        """
        gen_src = tmp_dir / "gen_sigs.go"
        gen_src.write_text(
            "\n".join([
                "package main",
                "",
                "import (",
                '\t"crypto/ed25519"',
                '\t"crypto/rand"',
                '\t"crypto/sha256"',
                '\t"encoding/base64"',
                '\t"encoding/json"',
                '\t"fmt"',
                '\t"os"',
                ")",
                "",
                "func main() {",
                "\tpub, priv, err := ed25519.GenerateKey(rand.Reader)",
                "\tif err != nil { panic(err) }",
                "\t_, otherPriv, err := ed25519.GenerateKey(rand.Reader)",
                "\tif err != nil { panic(err) }",
                "\tarchive := []byte(os.Args[1])",
                "\tinstaller := []byte(os.Args[2])",
                "\tversion := os.Args[3]",
                "\tarchSum := sha256.Sum256(archive)",
                "\tinstSum := sha256.Sum256(installer)",
                '\tstmt := fmt.Sprintf("mygo-update-file-2\\napp app.kacha.desktop\\nkind archive\\ntarget windows-amd64\\nversion %s\\nfrom \\nsha256 %x\\n", version, archSum[:])',
                "\tout := map[string]string{",
                '\t\t"publicKey":       base64.StdEncoding.EncodeToString(pub),',
                '\t\t"installerSig":    base64.StdEncoding.EncodeToString(ed25519.Sign(priv, instSum[:])),',
                '\t\t"badInstallerSig": base64.StdEncoding.EncodeToString(ed25519.Sign(otherPriv, instSum[:])),',
                '\t\t"signature":       base64.StdEncoding.EncodeToString(ed25519.Sign(priv, archSum[:])),',
                '\t\t"signature2":      base64.StdEncoding.EncodeToString(ed25519.Sign(priv, []byte(stmt))),',
                '\t\t"badSignature2":   base64.StdEncoding.EncodeToString(ed25519.Sign(otherPriv, []byte(stmt))),',
                "\t}",
                "\t_ = json.NewEncoder(os.Stdout).Encode(out)",
                "}",
            ])
            + "\n",
            encoding="utf-8",
        )
        gen = subprocess.run(
            ["go", "run", str(gen_src), ARCHIVE_BYTES.decode("ascii"), INSTALLER_BYTES.decode("ascii"), VERSION],
            cwd=tmp_dir,
            capture_output=True,
            text=True,
            encoding="utf-8",
            check=True,
        )
        sigs = json.loads(gen.stdout)

        pub_file = tmp_dir / "test_publisher_key.txt"
        pub_file.write_text(sigs["publicKey"] + "\n", encoding="utf-8")
        overlay_file = tmp_dir / "overlay.json"
        overlay_file.write_text(
            json.dumps({
                "Replace": {
                    str(publish_release.REPO_ROOT / "desktop" / "internal" / "updateservice" / "publisher_key.txt"): str(
                        pub_file
                    ),
                }
            }),
            encoding="utf-8",
        )
        exe_name = "verifyrelease.exe" if os.name == "nt" else "verifyrelease"
        verify_bin = tmp_dir / exe_name
        subprocess.run(
            ["go", "build", "-overlay", str(overlay_file), "-o", str(verify_bin), "./desktop/cmd/verifyrelease"],
            cwd=publish_release.REPO_ROOT,
            capture_output=True,
            text=True,
            encoding="utf-8",
            check=True,
        )
        return verify_bin, sigs

    def test_real_main_accepts_valid_signed_bundle_and_rejects_isolated_signature2_or_installer_sig_tampering(self):
        # Windows Defender 可能在刚执行完 verifyrelease.exe 后短暂持锁扫描，清理临时目录时忽略瞬时文件占用。
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as tool_tmp:
            verify_bin, sigs = self._generate_test_signatures_and_overlay_binary(Path(tool_tmp))

            def run_main_with_real_binary(
                *,
                signature2_value: str,
                installer_sig_value: str,
            ) -> tuple[object, FakeGitea]:
                for child in self.release_dir.iterdir():
                    child.unlink()
                desc = descriptor(signature=sigs["signature"], signature2=signature2_value)
                self.write_five_assets(four_assets(desc, installer_sig=installer_sig_value))
                gitea = FakeGitea()
                env = dict(os.environ)
                env["GITEA_TOKEN"] = "synthetic-e2e-token"
                with (
                    mock.patch.dict(os.environ, env, clear=True),
                    mock.patch.object(release_gate, "VERIFY_RELEASE_TOOL", (str(verify_bin),)),
                    contextlib.redirect_stdout(io.StringIO()),
                ):
                    try:
                        res: object = publish_release.main(
                            ["--release-dir", str(self.release_dir), "--base-url", BASE_URL, "--repo", REPO],
                            repo_root=self.root,
                            client_factory=gitea.factory,
                        )
                    except SystemExit as err:
                        res = str(err)
                return res, gitea

            # 1. 基线正例：两路真实签名均有效，完整通过真实 publish_release.main + verifyrelease 并完成原子发布。
            ok_code, ok_gitea = run_main_with_real_binary(
                signature2_value=sigs["signature2"],
                installer_sig_value=sigs["installerSig"],
            )
            self.assertEqual(ok_code, 0, f"有效五件套应通过真实 verifyrelease 发布，实际失败：{ok_code}")
            self.assertFalse(ok_gitea.releases[TAG]["draft"])

            # 2. 独立篡改 signature2（.exe.sig 完好有效，SHA256SUMS 已重算一致）：
            #    必须零远端请求退出，且错误明确指向 signature2，不得误报安装器签名错误。
            sig2_err, sig2_gitea = run_main_with_real_binary(
                signature2_value=sigs["badSignature2"],
                installer_sig_value=sigs["installerSig"],
            )
            self.assertNotEqual(sig2_err, 0)
            self.assertEqual(sig2_gitea.calls, [], "仅篡改 signature2 时不得发起任何远端调用")
            self.assertIn("signature2", str(sig2_err))
            self.assertNotIn(INSTALLER_SIG, str(sig2_err), "安装器 .exe.sig 完好时不得误报安装器签名错误")

            # 3. 对照：独立篡改 .exe.sig（signature2 完好有效，SHA256SUMS 已重算一致）：
            #    必须零远端请求退出，且错误明确指向 .exe.sig，不得误报 signature2 错误。
            inst_err, inst_gitea = run_main_with_real_binary(
                signature2_value=sigs["signature2"],
                installer_sig_value=sigs["badInstallerSig"],
            )
            self.assertNotEqual(inst_err, 0)
            self.assertEqual(inst_gitea.calls, [], "仅篡改 .exe.sig 时不得发起任何远端调用")
            self.assertIn(INSTALLER_SIG, str(inst_err))
            self.assertNotIn("signature2", str(inst_err), "signature2 完好时不得误报 signature2 错误")

    def test_real_verifyrelease_rejects_untrusted_signatures_before_any_remote_call(self):
        self.write_five_assets()
        gitea = FakeGitea()
        env = dict(os.environ)
        env["GITEA_TOKEN"] = "token"
        out = io.StringIO()
        # 经真实 publish_release.main 入口验证：将 Go 验签工作目录指向真实仓库根，内存 FakeGitea 断言零远端调用。
        real_verify = release_gate.verify_release_signatures

        def run_real_verify(release_dir, version, *, repo_root, changelog_path=None):
            return real_verify(
                release_dir,
                version,
                repo_root=publish_release.REPO_ROOT,
                changelog_path=changelog_path,
            )

        with (
            mock.patch.dict(os.environ, env, clear=True),
            mock.patch.object(release_gate, "verify_release_signatures", side_effect=run_real_verify),
            contextlib.redirect_stdout(out),
        ):
            with self.assertRaises(SystemExit) as caught:
                publish_release.main(
                    ["--release-dir", str(self.release_dir), "--base-url", BASE_URL, "--repo", REPO],
                    repo_root=self.root,
                    client_factory=gitea.factory,
                )
        self.assertIn("发布者签名", str(caught.exception))
        self.assertEqual(gitea.calls, [], "真实双验签失败时不得发起任何远端写操作")


if __name__ == "__main__":
    unittest.main()
