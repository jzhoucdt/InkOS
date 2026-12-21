"""Live account access, upload policy, and per-user OCR request limits."""

from collections import OrderedDict, deque
from collections.abc import Awaitable, Callable
from inspect import isawaitable
import math
import os
from threading import Lock
import time
from urllib.parse import quote

import httpx
from pydantic import BaseModel, Field
from starlette.concurrency import run_in_threadpool

from .env import get_env, get_env_float, get_env_int

DEFAULT_MAX_FILE_BYTES = 100 * 1024 * 1024


def configured_max_upload_bytes() -> int:
    for name in ("MAX_UPLOAD_BYTES", "FOLVEN_MAX_FILE_BYTES", "FOLVEN_DEFAULT_MAX_FILE_BYTES"):
        value = get_env(name) if name.startswith("FOLVEN_") else os.getenv(name)
        if value:
            try:
                parsed = int(value)
            except ValueError:
                continue
            if parsed > 0:
                return parsed
    return DEFAULT_MAX_FILE_BYTES


class AccessError(Exception):
    def __init__(self, status: int, code: str, detail: str, *, headers=None, **fields):
        super().__init__(detail)
        self.status = status
        self.body = {"code": code, "detail": detail, **fields}
        self.headers = headers


def file_too_large(limit: int, size: int) -> AccessError:
    return AccessError(413, "FILE_TOO_LARGE", "File exceeds maximum allowed size",
                       max_file_bytes=limit, file_bytes=size)


class Entitlements(BaseModel):
    inkos: bool
    dailyos: bool
    ocr: bool


class AccountAccess(BaseModel):
    role: str
    status: str
    entitlements: Entitlements
    storage_quota_bytes: int | None = Field(ge=0)
    dailyos_used_bytes: int = Field(ge=0)
    max_file_bytes: int = Field(ge=0)
    display_name: str | None = None

    @property
    def quota_bytes(self) -> int | None:
        return None if self.role == "owner" else self.storage_quota_bytes


AccessTransport = (
    httpx.AsyncBaseTransport | httpx.BaseTransport
    | Callable[[str], dict | AccountAccess | Awaitable[dict | AccountAccess]]
)


def raw_user_id(account: str) -> str:
    return account.removeprefix("dailyos:")


class AccessGuard:
    def __init__(self, db, *, internal_token: str, transport: AccessTransport | None = None,
                 ttl_seconds: float | None = None):
        self.db = db
        self.token = internal_token
        self.transport = transport
        internal_base = (os.getenv("DAILYOS_INTERNAL_BASE_URL") or "").strip()
        base_url = internal_base or (os.getenv("DAILYOS_API_URL") if internal_token else "")
        self.base_url = (base_url or "").strip().rstrip("/")
        self.host_header = (os.getenv("DAILYOS_HOST_HEADER") or "").strip() if not internal_base else ""
        self.ttl_seconds = (get_env_float("ACCESS_CACHE_TTL_SECONDS", 15.0)
                            if ttl_seconds is None else ttl_seconds)
        self._cache: OrderedDict[str, tuple[float, AccountAccess]] = OrderedDict()
        self._lock = Lock()
        self._invalidation = 0

    def invalidate(self, account: str) -> None:
        with self._lock:
            self._cache.pop(raw_user_id(account), None)
            self._invalidation += 1

    @staticmethod
    def _local_access() -> AccountAccess:
        quota = os.getenv("USER_STORAGE_QUOTA_BYTES") or get_env("DEFAULT_STORAGE_QUOTA_BYTES")
        return AccountAccess(
            role="user", status="active", entitlements=Entitlements(inkos=True, dailyos=True, ocr=True),
            storage_quota_bytes=int(quota) if quota else None, dailyos_used_bytes=0,
            max_file_bytes=configured_max_upload_bytes(),
        )

    async def _fetch(self, user_id: str) -> AccountAccess:
        transport = self.transport
        if callable(transport):
            result = await run_in_threadpool(transport, user_id)
            return AccountAccess.model_validate(await result if isawaitable(result) else result)
        if not self.base_url and transport is None:
            return self._local_access()
        if not self.token and transport is None:
            raise ValueError("Missing internal service token")
        path = f"/api/internal/users/{quote(user_id, safe='')}/access"
        return AccountAccess.model_validate(await self._internal_json("GET", path))

    @property
    def has_lookup_gateway(self) -> bool:
        return bool(self.base_url or isinstance(self.transport, (httpx.BaseTransport, httpx.AsyncBaseTransport)))

    async def lookup_user(self, query: str):
        try:
            return await self._internal_json("POST", "/api/internal/users/lookup", json={"query": query})
        except httpx.HTTPStatusError as exc:
            if exc.response.status_code in {400, 404}:
                return None
            raise AccessError(503, "LOOKUP_UNAVAILABLE", "Member lookup is temporarily unavailable") from exc
        except (httpx.HTTPError, ValueError, TypeError) as exc:
            raise AccessError(503, "LOOKUP_UNAVAILABLE", "Member lookup is temporarily unavailable") from exc

    async def _internal_json(self, method, path, **request_options):
        transport = self.transport if not callable(self.transport) else None
        if not self.token and transport is None:
            raise ValueError("Missing internal service token")
        options = {
            "base_url": self.base_url or "http://dailyos.test",
            "headers": {"X-Internal-Token": self.token},
            "timeout": 5.0,
            "trust_env": False,
        }
        if self.host_header:
            options["headers"]["Host"] = self.host_header
        if isinstance(transport, httpx.BaseTransport) and not isinstance(transport, httpx.AsyncBaseTransport):
            def fetch():
                with httpx.Client(transport=transport, **options) as client:
                    return client.request(method, path, **request_options).raise_for_status().json()

            return await run_in_threadpool(fetch)
        async with httpx.AsyncClient(transport=transport, **options) as client:
            return (await client.request(method, path, **request_options)).raise_for_status().json()

    async def require(self, account: str, *, ocr: bool = False) -> AccountAccess:
        user_id = raw_user_id(account)
        with self._lock:
            now = time.monotonic()
            while self._cache and next(iter(self._cache.values()))[0] <= now:
                self._cache.popitem(last=False)
            cached = self._cache.get(user_id)
            validation = self._invalidation
        if cached:
            access = cached[1]
        else:
            try:
                access = await self._fetch(user_id)
            except (httpx.HTTPError, ValueError, TypeError) as exc:
                self.invalidate(account)
                raise AccessError(503, "ACCESS_UNAVAILABLE", "Account access is temporarily unavailable") from exc
            with self._lock:
                if validation == self._invalidation:
                    self._cache.pop(user_id, None)
                    self._cache[user_id] = (time.monotonic() + self.ttl_seconds, access)
        if access.status == "banned":
            self.invalidate(account)
            raise AccessError(403, "ACCOUNT_BANNED", "Account is banned")
        if access.status == "pending_deletion":
            self.invalidate(account)
            raise AccessError(403, "ACCOUNT_PENDING_DELETION", "Account is pending deletion")
        if not access.entitlements.inkos:
            self.invalidate(account)
            raise AccessError(403, "ENTITLEMENT_DISABLED", "InkOS access is disabled")
        if ocr and not access.entitlements.ocr:
            self.invalidate(account)
            raise AccessError(403, "OCR_ENTITLEMENT_DISABLED", "OCR access is disabled")
        return access

    @staticmethod
    def max_file_bytes(access: AccountAccess, max_blob_bytes: int) -> int:
        if max_blob_bytes == DEFAULT_MAX_FILE_BYTES:
            return access.max_file_bytes
        return min(access.max_file_bytes, max_blob_bytes)

    def check_upload(self, account: str, sha256: str, size: int, access: AccountAccess, *,
                     max_blob_bytes: int) -> None:
        limit = self.max_file_bytes(access, max_blob_bytes)
        if size > limit:
            self.invalidate(account)
            raise file_too_large(limit, size)
        quota = access.quota_bytes
        if quota is None or self.db.existing_blobs(account, [sha256]):
            return
        used = access.dailyos_used_bytes + self.db.owner_used_bytes(account)
        if used + size > quota:
            self.invalidate(account)
            raise AccessError(413, "QUOTA_EXCEEDED", "Cloud storage quota exceeded",
                              used_bytes=used, quota_bytes=quota, incoming_bytes=size)


class SlidingWindowRateLimiter:
    def __init__(self, limit: int | None = None, *, clock=time.monotonic):
        self.limit = get_env_int("OCR_RATE_LIMIT_PER_MIN", 20) if limit is None else limit
        if self.limit < 1:
            raise ValueError("OCR rate limit must be a positive integer")
        self.clock = clock
        self._requests: OrderedDict[str, deque[float]] = OrderedDict()
        self._lock = Lock()

    def check(self, user_id: str) -> None:
        with self._lock:
            now = self.clock()
            cutoff = now - 60
            while self._requests and next(iter(self._requests.values()))[-1] <= cutoff:
                self._requests.popitem(last=False)
            requests = self._requests.setdefault(user_id, deque())
            while requests and requests[0] <= cutoff:
                requests.popleft()
            if len(requests) >= self.limit:
                retry_after = max(1, math.ceil(requests[0] + 60 - now))
                raise AccessError(
                    429, "OCR_RATE_LIMITED", "OCR rate limit exceeded",
                    headers={"Retry-After": str(retry_after)}, limit_per_min=self.limit, retry_after=retry_after,
                )
            requests.append(now)
            self._requests.move_to_end(user_id)
