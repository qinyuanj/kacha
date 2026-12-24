#!/usr/bin/env python3
"""把 Kacha Windows 五件套发布资产以 draft 原子翻正方式上传到 Gitea Release（#317）。

只从环境变量读取 GITEA_TOKEN；私钥不进入本脚本、仓库或发行资产。
上传前统一通过 release_gate + desktop/cmd/verifyrelease 完成五件套哈希与双验签核验；
新建发行先以 draft=true 创建，最后上传 update-windows-amd64.json，读回核对后单次 PATCH 翻正。
不对已转正的正式发行做静默换包；撤包应使用 prerelease=true 或 draft=true，严禁单删更新描述。
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import sys
import urllib.error
import urllib.request
import uuid
from pathlib import Path
from typing import Protocol
from urllib.parse import urlsplit

sys.path.insert(0, str(Path(__file__).resolve().parent))

import build_desktop  # noqa: E402
from release_gate import (  # noqa: E402
    CHECKSUMS,
    DESCRIPTOR,
    VERIFY_RELEASE_TOOL,
    desktop_version,
    release_notes_section,
    verify_release_bundle,
)

REPO_ROOT = Path(__file__).resolve().parent.parent
# 发布资产目录就是正式构建的产物目录（build_desktop.OUT）；--debug 的 build/debug/windows-amd64 不用于发布。
RELEASE_BUILD_DIR = build_desktop.OUT
DEFAULT_BASE_URL = "http://lzxsvn:3000"
OWNER_REPO = "qinyuanj/kacha-cd"
RELEASE_TOOL = VERIFY_RELEASE_TOOL
_DRAFT_PAGE_SIZE = 50


class GiteaError(RuntimeError):
    """Gitea API 请求失败。"""


class ReleaseApi(Protocol):
    def release_for_tag(self, tag: str) -> dict | None: ...
    def create_release(
        self, tag: str, name: str, body: str, *, draft: bool = True, prerelease: bool = False
    ) -> dict: ...
    def update_release(
        self,
        release_id: int,
        name: str,
        body: str,
        *,
        draft: bool | None = None,
        prerelease: bool | None = None,
    ) -> None: ...
    def list_assets(self, release_id: int) -> list[dict]: ...
    def delete_asset(self, release_id: int, asset_id: int) -> None: ...
    def upload_asset(self, release_id: int, filename: str, data: bytes) -> None: ...
    def download_asset(self, url: str) -> bytes: ...


class GiteaClient:
    """Gitea Release API 薄封装；404 表示资源不存在。"""

    def __init__(self, base_url: str, token: str, owner_repo: str) -> None:
        self._base = base_url.rstrip("/")
        self._origin = self._origin_of(self._base)
        self._api = f"{self._base}/api/v1/repos/{owner_repo}"
        self._token = token

    @staticmethod
    def _origin_of(url: str) -> tuple[str, str]:
        parts = urlsplit(url)
        return parts.scheme.lower(), parts.netloc.lower()

    def _request(
        self,
        method: str,
        path: str,
        *,
        payload: dict | None = None,
        raw: bytes | None = None,
        headers: dict[str, str] | None = None,
        allow_404: bool = False,
    ) -> tuple[int, bytes]:
        request_headers = {"Authorization": f"token {self._token}", "Accept": "application/json"}
        data: bytes | None = None
        if payload is not None:
            data = json.dumps(payload).encode("utf-8")
            request_headers["Content-Type"] = "application/json"
        elif raw is not None:
            data = raw
        request_headers.update(headers or {})
        request = urllib.request.Request(f"{self._api}{path}", data=data, method=method, headers=request_headers)
        try:
            with urllib.request.urlopen(request, timeout=300) as response:
                return response.status, response.read()
        except urllib.error.HTTPError as error:
            try:
                detail = error.read().decode("utf-8", "replace")
            finally:
                error.close()
            if error.code == 404 and allow_404:
                return 404, detail.encode("utf-8")
            raise GiteaError(f"Gitea 请求失败：{method} {path} → HTTP {error.code}：{detail}") from error
        except urllib.error.URLError as error:
            raise GiteaError(f"无法连接 Gitea（{self._api}{path}）：{error.reason}") from error

    def _json(self, method: str, path: str, **kwargs: object) -> tuple[int, object]:
        status, body = self._request(method, path, **kwargs)  # type: ignore[arg-type]
        return status, json.loads(body) if body else {}

    def release_for_tag(self, tag: str) -> dict | None:
        """按 tag 查询发行；Gitea 的 /releases/tags/{tag} 不返回 draft，404 时回落分页查 draft=true。"""
        status, body = self._json("GET", f"/releases/tags/{tag}", allow_404=True)
        if status == 200 and isinstance(body, dict):
            return body
        page = 1
        while True:
            _, items = self._json("GET", f"/releases?draft=true&page={page}&limit={_DRAFT_PAGE_SIZE}")
            if not isinstance(items, list) or not items:
                return None
            for item in items:
                if isinstance(item, dict) and item.get("tag_name") == tag and item.get("draft") is True:
                    return item
            if len(items) < _DRAFT_PAGE_SIZE:
                return None
            page += 1

    def create_release(
        self, tag: str, name: str, body: str, *, draft: bool = True, prerelease: bool = False
    ) -> dict:
        _, release = self._json(
            "POST",
            "/releases",
            payload={
                "tag_name": tag,
                "name": name,
                "body": body,
                "draft": draft,
                "prerelease": prerelease,
            },
        )
        return release  # type: ignore[return-value]

    def update_release(
        self,
        release_id: int,
        name: str,
        body: str,
        *,
        draft: bool | None = None,
        prerelease: bool | None = None,
    ) -> None:
        payload: dict[str, object] = {"name": name, "body": body}
        if draft is not None:
            payload["draft"] = draft
        if prerelease is not None:
            payload["prerelease"] = prerelease
        self._json("PATCH", f"/releases/{release_id}", payload=payload)

    def list_assets(self, release_id: int) -> list[dict]:
        _, assets = self._json("GET", f"/releases/{release_id}/assets")
        return assets  # type: ignore[return-value]

    def delete_asset(self, release_id: int, asset_id: int) -> None:
        self._request("DELETE", f"/releases/{release_id}/assets/{asset_id}")

    def upload_asset(self, release_id: int, filename: str, data: bytes) -> None:
        boundary = uuid.uuid4().hex
        body = (
            f"--{boundary}\r\n"
            f'Content-Disposition: form-data; name="attachment"; filename="{filename}"\r\n'
            "Content-Type: application/octet-stream\r\n\r\n"
        ).encode("utf-8") + data + f"\r\n--{boundary}--\r\n".encode("utf-8")
        self._request(
            "POST",
            f"/releases/{release_id}/assets",
            raw=body,
            headers={"Content-Type": f"multipart/form-data; boundary={boundary}"},
        )

    def download_asset(self, url: str) -> bytes:
        headers: dict[str, str] = {}
        if self._origin_of(url) == self._origin:
            headers["Authorization"] = f"token {self._token}"
        request = urllib.request.Request(url, method="GET", headers=headers)
        try:
            with urllib.request.urlopen(request, timeout=300) as response:
                return response.read()
        except urllib.error.HTTPError as error:
            try:
                detail = error.read().decode("utf-8", "replace")
            finally:
                error.close()
            raise GiteaError(f"下载远端资产失败：GET {url} → HTTP {error.code}：{detail}") from error
        except urllib.error.URLError as error:
            raise GiteaError(f"无法下载远端资产（{url}）：{error.reason}") from error


def collect_assets(release_dir: Path, version: str, *, repo_root: Path = REPO_ROOT) -> list[Path]:
    """上传前统一走 release_gate + verifyrelease 核验五件套齐全、SHA256SUMS 一致与双验签通过。"""
    return verify_release_bundle(release_dir, version, repo_root=repo_root)


def release_body(repo_root: Path, version: str) -> str:
    """发布说明：唯一来源 docs/release/changelog.md 当前版本那一节（ADR 0024）。"""
    return release_notes_section(repo_root, version).rstrip()


def upload_replace(api: ReleaseApi, release_id: int, filename: str, data: bytes) -> None:
    for asset in api.list_assets(release_id):
        if asset["name"] == filename:
            api.delete_asset(release_id, int(asset["id"]))
    api.upload_asset(release_id, filename, data)


def verify_remote_assets(api: ReleaseApi, release_id: int, expected: dict[str, bytes]) -> None:
    """翻正前读回远端五件套并逐字节核对 SHA-256；任一缺失、多余或字节不符均拒绝翻正。"""
    remote_assets = api.list_assets(release_id)
    by_name: dict[str, dict] = {}
    for asset in remote_assets:
        name = str(asset.get("name", ""))
        if name in by_name:
            raise SystemExit(f"远端草稿存在重复附件 {name}；停止翻正，请检查草稿附件后重试")
        by_name[name] = asset

    expected_names = set(expected)
    actual_names = set(by_name)
    if actual_names != expected_names:
        missing = sorted(expected_names - actual_names)
        extra = sorted(actual_names - expected_names)
        raise SystemExit(
            f"远端草稿附件与五件套不一致（缺失：{missing or '无'}，多余：{extra or '无'}）；拒绝翻正"
        )

    for name, local_bytes in expected.items():
        download_url = str(by_name[name].get("browser_download_url", "")).strip()
        if not download_url:
            raise SystemExit(f"远端草稿附件 {name} 缺少 browser_download_url；拒绝翻正")
        remote_bytes = api.download_asset(download_url)
        if hashlib.sha256(remote_bytes).hexdigest() != hashlib.sha256(local_bytes).hexdigest():
            raise SystemExit(f"远端草稿附件 {name} 读回哈希与本地文件不一致；拒绝翻正（保持 draft）")


def publish(api: ReleaseApi, version: str, body: str, paths: list[Path]) -> None:
    tag = f"v{version}"
    existing = api.release_for_tag(tag)
    if existing is None:
        release = api.create_release(tag, version, body, draft=True, prerelease=False)
        release_id = int(release["id"])
        is_retry_draft = False
    else:
        if existing.get("draft") is not True:
            raise SystemExit(
                f"发行 {tag} 已是正式发布（draft=false），禁止静默换包；"
                f"如需撤回，请将原发行设为 prerelease: true 或 draft: true（严禁单独删除 {DESCRIPTOR}），"
                "再以新版本号重新发版"
            )
        release_id = int(existing["id"])
        is_retry_draft = True

    if is_retry_draft:
        # 草稿重试先撤下远端旧更新描述，避免半套替换期间残留旧清单。
        for asset in api.list_assets(release_id):
            if asset["name"] == DESCRIPTOR:
                api.delete_asset(release_id, int(asset["id"]))

    local_bytes = {path.name: path.read_bytes() for path in paths}
    non_descriptor = [path for path in paths if path.name != DESCRIPTOR]
    descriptor_path = next(path for path in paths if path.name == DESCRIPTOR)

    for path in non_descriptor:
        if is_retry_draft:
            upload_replace(api, release_id, path.name, local_bytes[path.name])
        else:
            api.upload_asset(release_id, path.name, local_bytes[path.name])

    # 更新描述严格最后上传，随后读回核对五件套完整一致，再单次 PATCH 原子翻正。
    if is_retry_draft:
        upload_replace(api, release_id, DESCRIPTOR, local_bytes[DESCRIPTOR])
    else:
        api.upload_asset(release_id, DESCRIPTOR, local_bytes[DESCRIPTOR])

    verify_remote_assets(api, release_id, local_bytes)
    api.update_release(release_id, version, body, draft=False, prerelease=False)


def main(
    argv: list[str] | None = None,
    *,
    repo_root: Path = REPO_ROOT,
    client_factory: type[ReleaseApi] | object = GiteaClient,
) -> int:
    parser = argparse.ArgumentParser(description="把完整 Windows 五件套发布资产上传到 Gitea Release")
    parser.add_argument(
        "--release-dir",
        default=str(repo_root / RELEASE_BUILD_DIR),
        help="发布资产目录（默认：正式构建输出目录 build/windows-amd64）",
    )
    parser.add_argument("--base-url", default=DEFAULT_BASE_URL)
    parser.add_argument("--repo", default=OWNER_REPO)
    args = parser.parse_args(argv)

    token = os.environ.get("GITEA_TOKEN", "").strip()
    if not token:
        raise SystemExit("缺少环境变量 GITEA_TOKEN：发布脚本只从环境变量读取 token")
    version = desktop_version(repo_root)
    release_dir = Path(args.release_dir)
    paths = collect_assets(release_dir, version, repo_root=repo_root)
    body = release_body(repo_root, version)
    api = client_factory(args.base_url, token, args.repo)  # type: ignore[operator]
    try:
        publish(api, version, body, paths)
    except GiteaError as error:
        raise SystemExit(str(error)) from error
    print(f"发布完成：{args.base_url.rstrip('/')}/{args.repo}/releases/tag/v{version}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
