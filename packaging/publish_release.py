#!/usr/bin/env python3
"""把 Kacha Windows 五件套发布资产以 draft 原子翻正方式上传到 Gitea Release（#317）。

只从环境变量读取 GITEA_TOKEN；私钥不进入本脚本、仓库或发行资产。
上传前统一由 release_gate 冻结字节快照并调用 desktop/cmd/verifyrelease 完成双验签核验；
后续所有上传与读回核对只用这份内存快照，不重读磁盘文件。
新建发行先以 draft=true 创建（仅当 tag 明确 404 不存在），最后上传 update-windows-amd64.json，
读回核对全部 5 份远端资产一致后单次 PATCH 翻正。已存在 tag 或状态不明一律零远端写拒绝。
本机按规范化 (origin, repo, tag) 持有跨进程排他锁直至翻正完成或异常退出；跨机器或 Gitea Web 手工操作须遵循单写入者运维前提。
HTTP 客户端直连（不走代理）；API 禁止跟随重定向；下载仅在首跳同源请求带 token，跳转后一律无凭据。
不对已转正的正式发行做静默换包；撤包应使用 prerelease=true 或 draft=true，严禁单删更新描述。
"""

from __future__ import annotations

import argparse
import contextlib
import errno
import hashlib
import ipaddress
import json
import os
import re
import socket
import sys
import threading
import urllib.error
import urllib.parse
import urllib.request
import uuid
from collections.abc import Iterator
from collections.abc import Mapping
from pathlib import Path
from typing import Protocol
from urllib.parse import urlsplit

if os.name == "nt":
    import ctypes
    from ctypes import wintypes
elif not sys.platform.startswith("linux"):
    import fcntl
    import pwd

sys.path.insert(0, str(Path(__file__).resolve().parent))

import build_desktop  # noqa: E402
from release_gate import (  # noqa: E402
    DESCRIPTOR,
    desktop_version,
    ensure_formal_version,
    release_notes_section,
    verify_release_bundle,
)

REPO_ROOT = Path(__file__).resolve().parent.parent
# 发布资产目录就是正式构建的产物目录（build_desktop.OUT）；--debug 的 build/debug/windows-amd64 不用于发布。
RELEASE_BUILD_DIR = build_desktop.OUT
DEFAULT_BASE_URL = "http://lzxsvn:3000"
OWNER_REPO = "qinyuanj/kacha-cd"
_REDIRECT_CODES = (301, 302, 303, 307, 308)
_MAX_DOWNLOAD_REDIRECTS = 5
_PUBLISH_LOCK_GUARD = threading.Lock()
_PUBLISH_LOCKS_HELD: set[str] = set()
_WIN32_WAIT_OBJECT_0 = 0x00000000
_WIN32_WAIT_ABANDONED = 0x00000080
_WIN32_WAIT_TIMEOUT = 0x00000102
_WIN32_KERNEL32: object | None = None


class GiteaError(RuntimeError):
    """Gitea API 或资产下载失败。"""


def _origin_of(url: str) -> tuple[str, str, int]:
    text = url.strip()
    if any(ord(ch) < 0x20 or ch == "\x7f" for ch in text):
        raise ValueError(f"地址包含控制字符：{url!r}")
    try:
        parts = urlsplit(text)
    except ValueError as error:
        raise ValueError(f"无法解析地址 authority：{error}") from error
    scheme = parts.scheme.lower()
    if scheme not in ("http", "https"):
        raise ValueError(f"不支持的协议 {scheme!r}，仅支持 http/https")
    netloc = parts.netloc
    if "%" in netloc:
        raise ValueError(f"authority 不允许 percent-encoding 或 IPv6 scope 标识：{netloc!r}")
    if "\\" in netloc or "@" in netloc or any(ch.isspace() for ch in netloc):
        raise ValueError(f"authority 不允许反斜杠、用户信息或空白字符：{netloc!r}")
    default_port = 443 if scheme == "https" else 80
    port = parts.port if parts.port is not None else default_port
    if port < 1 or port > 65535:
        raise ValueError(f"端口超出有效范围：{port}")
    host = (parts.hostname or "").lower()
    if not host:
        raise ValueError("缺少主机名")
    if ":" in host:
        try:
            host = ipaddress.IPv6Address(host).compressed
        except ValueError as error:
            raise ValueError(f"无效的 IPv6 地址字面量：{host!r}") from error
    return scheme, host, port


def _format_origin(origin: tuple[str, str, int]) -> str:
    scheme, host, port = origin
    host_repr = f"[{host}]" if ":" in host else host
    return f"{scheme}://{host_repr}:{port}"


def _normalized_origin(origin_or_base_url: str) -> str:
    try:
        origin = _origin_of(origin_or_base_url)
    except ValueError as error:
        raise SystemExit(f"发布目标地址 origin 无效（{origin_or_base_url!r}）：{error}") from error
    return _format_origin(origin)


def publish_lock_key(origin_or_base_url: str, repo: str, tag: str) -> str:
    """规范化 (origin, repo, tag) 为本机跨进程发布锁键（复用 _origin_of 归一 scheme/host/numeric port）。"""
    normalized_repo = repo.strip().strip("/").lower()
    if not normalized_repo:
        raise SystemExit(f"发布仓库名不能为空：{repo!r}")
    return f"{_normalized_origin(origin_or_base_url)}\n{normalized_repo}\n{tag}"


def _lock_digest(lock_key: str, namespace: str | None) -> str:
    payload = lock_key if not namespace else f"{namespace}\0{lock_key}"
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()[:32]


def _win32_kernel32():  # noqa: ANN202
    global _WIN32_KERNEL32
    with _PUBLISH_LOCK_GUARD:
        if _WIN32_KERNEL32 is None:
            k32 = ctypes.WinDLL("kernel32", use_last_error=True)
            k32.CreateMutexW.argtypes = [wintypes.LPVOID, wintypes.BOOL, wintypes.LPCWSTR]
            k32.CreateMutexW.restype = wintypes.HANDLE
            k32.WaitForSingleObject.argtypes = [wintypes.HANDLE, wintypes.DWORD]
            k32.WaitForSingleObject.restype = wintypes.DWORD
            k32.ReleaseMutex.argtypes = [wintypes.HANDLE]
            k32.ReleaseMutex.restype = wintypes.BOOL
            k32.CloseHandle.argtypes = [wintypes.HANDLE]
            k32.CloseHandle.restype = wintypes.BOOL
            _WIN32_KERNEL32 = k32
        return _WIN32_KERNEL32


@contextlib.contextmanager
def _acquire_win32_mutex(lock_key: str, digest: str) -> Iterator[str]:
    """Windows 登录会话共享 Win32 Named Mutex：不读取 TEMP/TMP/TMPDIR，崩溃由内核自动清理。"""
    k32 = _win32_kernel32()
    mutex_name = f"Local\\kacha-publish-{digest}"
    handle = k32.CreateMutexW(None, False, mutex_name)
    if not handle:
        err = ctypes.get_last_error()
        raise SystemExit(f"创建本机发布锁失败（{mutex_name}，WinError {err}）；本次调用零远端请求")
    owned = False
    try:
        wait_result = k32.WaitForSingleObject(handle, 0)
        if wait_result in (_WIN32_WAIT_OBJECT_0, _WIN32_WAIT_ABANDONED):
            owned = True
        elif wait_result == _WIN32_WAIT_TIMEOUT:
            raise SystemExit(
                f"同一目标（{lock_key}）已有另一发布进程正在执行，拒绝并发发布；本次调用零远端请求（锁 {mutex_name}）"
            )
        else:
            err = ctypes.get_last_error()
            raise SystemExit(
                f"获取本机发布锁失败（{mutex_name}，wait={wait_result}，WinError {err}）；本次调用零远端请求"
            )
        yield mutex_name
    finally:
        if owned:
            k32.ReleaseMutex(handle)
        k32.CloseHandle(handle)


@contextlib.contextmanager
def _acquire_linux_abstract_socket(lock_key: str, digest: str) -> Iterator[str]:
    """Linux 抽象 Unix Domain Socket：不依赖 TEMP/TMP/TMPDIR/HOME 或磁盘文件，进程退出内核自动回收。"""
    abstract_name = f"kacha-publish-{digest}"
    sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    try:
        try:
            sock.bind(b"\x00" + abstract_name.encode("ascii"))
        except OSError as error:
            if error.errno == errno.EADDRINUSE:
                raise SystemExit(
                    f"同一目标（{lock_key}）已有另一发布进程正在执行，拒绝并发发布；本次调用零远端请求（锁 @{abstract_name}）"
                ) from error
            raise SystemExit(f"获取本机发布锁失败（@{abstract_name}）：{error}；本次调用零远端请求") from error
        yield f"@{abstract_name}"
    finally:
        sock.close()


@contextlib.contextmanager
def _acquire_posix_account_flock(lock_key: str, digest: str) -> Iterator[str]:
    """非 Linux POSIX 回退：基于系统账号固定主目录（经 passwd 查询，忽略 TEMP/TMP/TMPDIR/HOME）的 flock。"""
    pw_dir = pwd.getpwuid(os.getuid()).pw_dir
    if not pw_dir:
        raise SystemExit("无法确定当前系统账号的固定锁目录；本次调用零远端请求")
    base_dir = Path(pw_dir) / ".kacha-publish-locks"
    base_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    lock_path = base_dir / f"kacha-publish-{digest}.lock"
    fd: int | None = None
    locked = False
    try:
        fd = os.open(str(lock_path), os.O_RDWR | os.O_CREAT, 0o600)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            locked = True
        except OSError as error:
            if error.errno in (errno.EACCES, errno.EAGAIN, errno.EWOULDBLOCK):
                raise SystemExit(
                    f"同一目标（{lock_key}）已有另一发布进程正在执行，拒绝并发发布；本次调用零远端请求（锁文件 {lock_path}）：{error}"
                ) from error
            raise SystemExit(f"获取本机发布锁失败（锁文件 {lock_path}）：{error}；本次调用零远端请求") from error
        yield str(lock_path)
    finally:
        if fd is not None:
            if locked:
                try:
                    fcntl.flock(fd, fcntl.LOCK_UN)
                except OSError:
                    pass
            os.close(fd)


@contextlib.contextmanager
def acquire_publish_lock(lock_key: str, *, _lock_namespace: str | None = None) -> Iterator[str]:
    """按 lock_key 持有本机跨进程排他锁；拿不到锁立即抛 SystemExit，绝不阻塞等待。

    默认锁载体不取自进程临时目录（TEMP/TMP/TMPDIR）：
    - Windows：当前 Windows 登录会话内的 Win32 Named Mutex（Local\\kacha-publish-<hash>）；
    - Linux：当前主机 network namespace 内的 Abstract Unix Domain Socket（@kacha-publish-<hash>）；
    - 其他 POSIX：当前系统账号固定主目录下的 .kacha-publish-locks/ 配合 fcntl.flock；
    同时叠加进程内互斥与 active key 集合防止同进程重入。
    _lock_namespace 仅限测试隔离边界使用，默认 None 始终走真实操作系统共享锁。
    """
    digest = _lock_digest(lock_key, _lock_namespace)
    held_id = f"{os.name}:{sys.platform}:{digest}"

    with _PUBLISH_LOCK_GUARD:
        if held_id in _PUBLISH_LOCKS_HELD:
            raise SystemExit(f"本进程已有另一发布线程正在执行同一目标（{lock_key}），拒绝并发发布；本次调用零远端请求")
        _PUBLISH_LOCKS_HELD.add(held_id)

    try:
        if os.name == "nt":
            backend = _acquire_win32_mutex(lock_key, digest)
        elif sys.platform.startswith("linux"):
            backend = _acquire_linux_abstract_socket(lock_key, digest)
        else:
            backend = _acquire_posix_account_flock(lock_key, digest)
        with backend as lock_id:
            yield lock_id
    finally:
        with _PUBLISH_LOCK_GUARD:
            _PUBLISH_LOCKS_HELD.discard(held_id)


class _NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    """禁止 urllib 自动跟随任何重定向，防止默认实现把 Authorization 透传给跨源目标。"""

    def redirect_request(self, req, fp, code, msg, headers, newurl):  # noqa: N802, ANN001
        return None


def _direct_opener() -> urllib.request.OpenerDirector:
    """内网发布 HTTP 客户端明确直连（ProxyHandler({})），不依赖机器环境变量或系统代理配置。"""
    return urllib.request.build_opener(urllib.request.ProxyHandler({}), _NoRedirectHandler())


class ReleaseApi(Protocol):
    @property
    def lock_scope(self) -> tuple[str, str]: ...
    def release_for_tag(self, tag: str) -> dict | None: ...
    def tag_exists(self, tag: str) -> bool: ...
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
    """Gitea Release API 薄封装；404 表示资源不存在，非 404 错误一律报错不猜测状态。"""

    def __init__(self, base_url: str, token: str, owner_repo: str) -> None:
        self._base = base_url.strip().rstrip("/")
        try:
            self._origin = _origin_of(self._base)
        except ValueError as error:
            raise GiteaError(f"Gitea 地址 origin 无效（{base_url!r}）：{error}") from error
        self._owner_repo = owner_repo.strip().strip("/")
        # 用于构造 API 路径和锁键的两段名称不接受 URL 转义或路径归一化。
        segments = self._owner_repo.split("/")
        if len(segments) != 2 or any(
            s in (".", "..") or not re.fullmatch(r"[A-Za-z0-9_.-]+", s) for s in segments
        ):
            raise GiteaError("Gitea 仓库名应为未转义的 owner/repo")
        self._api = f"{self._base}/api/v1/repos/{self._owner_repo}"
        self._token = token
        self._api_opener = _direct_opener()

    @property
    def lock_scope(self) -> tuple[str, str]:
        """本机发布锁作用域：直接取自本客户端实际请求目标 (origin, owner_repo)，避免与网络目标漂移。"""
        return _format_origin(self._origin), self._owner_repo.lower()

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
            with self._api_opener.open(request, timeout=300) as response:
                if response.status in _REDIRECT_CODES:
                    raise GiteaError(f"Gitea API 拒绝跟随重定向：{method} {path} → HTTP {response.status}")
                return response.status, response.read()
        except urllib.error.HTTPError as error:
            try:
                detail = error.read().decode("utf-8", "replace")
                status = error.code
            finally:
                error.close()
            if status in _REDIRECT_CODES:
                raise GiteaError(f"Gitea API 禁止重定向：{method} {path} → HTTP {status}") from error
            if status == 404 and allow_404:
                return 404, detail.encode("utf-8")
            raise GiteaError(f"Gitea 请求失败：{method} {path} → HTTP {status}：{detail}") from error
        except urllib.error.URLError as error:
            raise GiteaError(f"无法连接 Gitea（{self._api}{path}）：{error.reason}") from error

    @staticmethod
    def _parse_json(raw: bytes, context: str) -> object:
        def unique_object(pairs: list[tuple[str, object]]) -> dict:
            obj: dict[str, object] = {}
            for key, value in pairs:
                if key in obj:
                    raise ValueError(f"JSON 对象存在重复键 {key!r}")
                obj[key] = value
            return obj

        def reject_constant(value: str) -> object:
            raise ValueError(f"JSON 不允许非有限常量 {value}")

        try:
            return json.loads(
                raw.decode("utf-8"),
                object_pairs_hook=unique_object,
                parse_constant=reject_constant,
            )
        except (UnicodeDecodeError, ValueError) as error:
            raise GiteaError(f"Gitea 返回的{context}不是有效 JSON：{error}") from error

    @classmethod
    def _parse_json_object(cls, raw: bytes, context: str) -> dict:
        if not raw.strip():
            raise GiteaError(f"Gitea 返回的{context}响应为空，状态不明")
        parsed = cls._parse_json(raw, f"{context}，状态不明")
        if not isinstance(parsed, dict):
            raise GiteaError(f"Gitea 返回的{context}不是 JSON 对象，状态不明")
        return parsed

    def _json(self, method: str, path: str, **kwargs: object) -> tuple[int, object]:
        status, body = self._request(method, path, **kwargs)  # type: ignore[arg-type]
        if not body:
            return status, {}
        return status, self._parse_json(body, f"{method} {path}")

    def release_for_tag(self, tag: str) -> dict | None:
        """按 tag 查询发行（含草稿）。

        Gitea 28.4.0 对持有 release 写权限 token 的凭据支持通过 GET /releases/tags/{tag} 直接查到 draft；
        仅允许 HTTP 200（合法 JSON 对象且 tag_name/id/draft 完整）或明确 HTTP 404，
        其他任何 2xx（如 201/204）或响应格式异常一律抛 GiteaError。
        """
        status, raw = self._request("GET", f"/releases/tags/{tag}", allow_404=True)
        if status == 404:
            return None
        if status != 200:
            raise GiteaError(f"查询发行 {tag} 返回非预期状态码 HTTP {status}，状态不明")
        body = self._parse_json_object(raw, f"发行 {tag}")
        if body.get("tag_name") != tag:
            raise GiteaError(f"Gitea 返回的发行 tag（{body.get('tag_name')!r}）与请求 {tag} 不一致，状态不明")
        release_id = body.get("id")
        if type(release_id) is not int or release_id <= 0 or type(body.get("draft")) is not bool:
            raise GiteaError(f"Gitea 返回的发行 {tag} 缺少正整数 id 或布尔 draft 字段，状态不明")
        return body

    def tag_exists(self, tag: str) -> bool:
        """查询远端仓库 tag 是否存在：仅允许 HTTP 200（有效 tag JSON）或明确 404，其余一律抛 GiteaError。"""
        status, raw = self._request("GET", f"/tags/{tag}", allow_404=True)
        if status == 404:
            return False
        if status != 200:
            raise GiteaError(f"查询 tag {tag} 返回非预期状态码 HTTP {status}，状态不明")
        body = self._parse_json_object(raw, f"tag {tag}")
        if body.get("name") != tag:
            raise GiteaError(f"Gitea 返回的 tag 名称（{body.get('name')!r}）与请求 {tag} 不一致，状态不明")
        return True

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
        if not isinstance(release, dict) or type(release.get("id")) is not int or release["id"] <= 0:
            raise GiteaError(f"创建发行 {tag} 返回格式异常（不是带正整数 id 的 JSON 对象），状态不明")
        return release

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
        if not isinstance(assets, list) or not all(isinstance(item, dict) for item in assets):
            raise GiteaError(f"查询发行 {release_id} 附件列表返回格式异常（期望对象数组）")
        return assets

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
        """下载草稿附件：仅首跳同源请求带 token；跳转目标一律以无凭据 http/https GET 跟随。"""
        current = url.strip()
        for hop in range(_MAX_DOWNLOAD_REDIRECTS + 1):
            try:
                current_origin = _origin_of(current)
            except ValueError as error:
                raise GiteaError(f"拒绝非法资产下载地址（{current!r}）：{error}") from error
            headers: dict[str, str] = {}
            if hop == 0 and current_origin == self._origin:
                headers["Authorization"] = f"token {self._token}"
            request = urllib.request.Request(current, method="GET", headers=headers)
            try:
                with self._api_opener.open(request, timeout=300) as response:
                    if response.status in _REDIRECT_CODES:
                        raise GiteaError(f"下载资产遇到未处理重定向：HTTP {response.status}")
                    return response.read()
            except urllib.error.HTTPError as error:
                try:
                    detail = error.read().decode("utf-8", "replace")
                    status = error.code
                    location = error.headers.get("Location") if error.headers else None
                finally:
                    error.close()
                if status in _REDIRECT_CODES:
                    if not location:
                        raise GiteaError(f"下载远端资产重定向缺少 Location：HTTP {status}") from error
                    current = urllib.parse.urljoin(current, location)
                    continue
                raise GiteaError(f"下载远端资产失败：GET {current} → HTTP {status}：{detail}") from error
            except urllib.error.URLError as error:
                raise GiteaError(f"无法下载远端资产（{current}）：{error.reason}") from error
        raise GiteaError(f"下载远端资产重定向次数过多（超过 {_MAX_DOWNLOAD_REDIRECTS} 次）：{url}")


def collect_assets(release_dir: Path, version: str, *, repo_root: Path = REPO_ROOT) -> dict[str, bytes]:
    """上传前统一走 release_gate 冻结快照并调用 Go verifyrelease 核验，返回不可变字节快照。"""
    return verify_release_bundle(release_dir, version, repo_root=repo_root)


def release_body(repo_root: Path, version: str) -> str:
    """发布说明：唯一来源 docs/release/changelog.md 当前版本那一节（ADR 0024）。"""
    return release_notes_section(repo_root, version).rstrip()


def upload_replace(api: ReleaseApi, release_id: int, filename: str, data: bytes) -> None:
    for asset in api.list_assets(release_id):
        if asset["name"] == filename:
            api.delete_asset(release_id, int(asset["id"]))
    api.upload_asset(release_id, filename, data)


def verify_remote_assets(api: ReleaseApi, release_id: int, expected: Mapping[str, bytes]) -> None:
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


def _resolve_lock_scope(api: ReleaseApi) -> tuple[str, str]:
    scope = getattr(api, "lock_scope", None)
    if isinstance(scope, tuple) and len(scope) == 2 and all(isinstance(part, str) and part.strip() for part in scope):
        return scope[0], scope[1]
    raise SystemExit(f"发布客户端 {type(api).__name__} 缺少有效的 lock_scope=(base_url, owner_repo)，拒绝无锁发布")


def publish(
    api: ReleaseApi,
    version: str,
    body: str,
    snapshot: Mapping[str, bytes],
    *,
    _lock_namespace: str | None = None,
) -> None:
    version = ensure_formal_version(version)
    tag = f"v{version}"
    origin, repo = _resolve_lock_scope(api)
    lock_key = publish_lock_key(origin, repo, tag)
    with acquire_publish_lock(lock_key, _lock_namespace=_lock_namespace):
        existing = api.release_for_tag(tag)
        if existing is not None and existing.get("draft") is not True:
            raise SystemExit(
                f"发行 {tag} 已是正式发布或状态不明（draft 非 True），禁止静默换包；"
                f"如需撤回，请将原发行设为 prerelease: true 或 draft: true（严禁单独删除 {DESCRIPTOR}），"
                "再以新版本号重新发版"
            )

        # draft=true 不能证明从未公开：以远端 tag 存在性区分「从未公开的草稿」与「曾公开后转回 draft 的版本」。
        # 只有明确 404（tag_exists 返回 False）才可继续；已存在 tag 或查询异常/状态不明一律在任何远端写操作前拒绝。
        tag_present = api.tag_exists(tag)
        if tag_present is True:
            raise SystemExit(
                f"发行标签 {tag} 在远端仓库已存在：无论是既有 tag 无 release，还是曾公开后撤回为草稿，"
                f"均禁止在 {tag} 上修改附件或静默创建发布；请以新版本号重新发版"
            )
        if tag_present is not False:
            raise SystemExit(f"发行标签 {tag} 状态不明（返回 {tag_present!r}）；拒绝发起任何远端写操作")

        if existing is None:
            release = api.create_release(tag, version, body, draft=True, prerelease=False)
            release_id = int(release["id"])
            is_retry_draft = False
        else:
            release_id = int(existing["id"])
            is_retry_draft = True

        if is_retry_draft:
            # 从未公开的草稿重试：先撤下远端旧更新描述，避免半套替换期间残留旧清单。
            for asset in api.list_assets(release_id):
                if asset["name"] == DESCRIPTOR:
                    api.delete_asset(release_id, int(asset["id"]))

        local_bytes = dict(snapshot)
        non_descriptor = [name for name in local_bytes if name != DESCRIPTOR]
        for name in non_descriptor:
            if is_retry_draft:
                upload_replace(api, release_id, name, local_bytes[name])
            else:
                api.upload_asset(release_id, name, local_bytes[name])

        # 更新描述严格最后上传，随后读回核对全部五件套一致，再单次 PATCH 原子翻正。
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
    _lock_namespace: str | None = None,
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
    version = ensure_formal_version(desktop_version(repo_root))
    release_dir = Path(args.release_dir)
    snapshot = collect_assets(release_dir, version, repo_root=repo_root)
    body = release_body(repo_root, version)
    try:
        api = client_factory(args.base_url, token, args.repo)  # type: ignore[operator]
        publish(api, version, body, snapshot, _lock_namespace=_lock_namespace)
    except GiteaError as error:
        raise SystemExit(str(error)) from error
    print(f"发布完成：{args.base_url.rstrip('/')}/{args.repo}/releases/tag/v{version}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
