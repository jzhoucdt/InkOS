"""Public captcha settings and optional SMS forwarding."""

import os
from threading import Lock
from time import monotonic

import httpx
from fastapi import FastAPI, HTTPException, Response
from fastapi.responses import JSONResponse
from pydantic import BaseModel


LIFEOS_ID_TIMEOUT = httpx.Timeout(connect=3.0, read=5.0, write=3.0, pool=3.0)
CAPTCHA_CONFIG_TTL = 60.0


class SmsSendCode(BaseModel):
    phone: str
    purpose: str | None = None
    invite_code: str | None = None
    captcha_verify_param: str | None = None


def _captcha_config(enabled=False, prefix: str | None = None, scene_id: str | None = None, region="cn"):
    fields = {"enabled": enabled, "prefix": prefix, "scene_id": scene_id, "region": region}
    return {**fields, **{f"captcha_{key}": value for key, value in fields.items()}}


def _nonempty_string(value: object) -> str | None:
    if isinstance(value, str):
        return value.strip() or None
    return None


def _issuer_origin(issuer: str) -> str:
    try:
        url = httpx.URL(issuer)
        if url.scheme in {"http", "https"} and url.host:
            return str(url.copy_with(path="/", query=None, fragment=None, username=None, password=None)).rstrip("/")
    except httpx.InvalidURL:
        pass
    return ""


def register_captcha_routes(app: FastAPI, transport: httpx.BaseTransport | None = None):
    lifeos_id_url = os.getenv("LIFEOS_ID_BASE_URL", "").strip().rstrip("/")
    config_url = lifeos_id_url or _issuer_origin(os.getenv("OIDC_ISSUER", "").strip())
    enabled_env = os.getenv("ALIYUN_CAPTCHA_ENABLED")
    local_config = _captcha_config()
    if enabled_env is not None:
        local_config = _captcha_config(
            enabled_env.strip().lower() in {"1", "true", "yes", "on"},
            _nonempty_string(os.getenv("ALIYUN_CAPTCHA_PREFIX")),
            _nonempty_string(os.getenv("ALIYUN_CAPTCHA_SCENE_ID")),
            _nonempty_string(os.getenv("ALIYUN_CAPTCHA_REGION")) or "cn",
        )

    cache_lock = Lock()
    cached_config = local_config
    expires_at = 0.0

    @app.get("/api/auth/captcha-config")
    @app.get("/api/v1/auth/captcha-config")
    def captcha_config():
        nonlocal cached_config, expires_at
        if enabled_env is not None or not config_url:
            return local_config

        with cache_lock:
            if monotonic() < expires_at:
                return cached_config

            cached_config = local_config
            try:
                with httpx.Client(timeout=LIFEOS_ID_TIMEOUT, transport=transport) as client:
                    response = client.get(f"{config_url}/api/id/config")
                    response.raise_for_status()
                upstream = response.json()
                if isinstance(upstream, dict) and isinstance(upstream.get("captcha_enabled"), bool):
                    cached_config = _captcha_config(
                        upstream["captcha_enabled"],
                        _nonempty_string(upstream.get("captcha_prefix")),
                        _nonempty_string(upstream.get("captcha_scene_id")),
                        _nonempty_string(upstream.get("captcha_region")) or "cn",
                    )
            except (httpx.HTTPError, httpx.InvalidURL, ValueError):
                pass
            expires_at = monotonic() + CAPTCHA_CONFIG_TTL
            return cached_config

    if lifeos_id_url:
        @app.post("/api/auth/sms/send-code")
        def send_sms_code(body: SmsSendCode):
            try:
                with httpx.Client(timeout=LIFEOS_ID_TIMEOUT, transport=transport) as client:
                    upstream = client.post(
                        f"{lifeos_id_url}/api/id/sms/send-code", json=body.model_dump(exclude_unset=True),
                    )
                headers = {}
                if retry_after := upstream.headers.get("Retry-After"):
                    headers["Retry-After"] = retry_after
                if not upstream.content:
                    return Response(status_code=upstream.status_code, headers=headers)
                return JSONResponse(upstream.json(), status_code=upstream.status_code, headers=headers)
            except (httpx.HTTPError, httpx.InvalidURL, ValueError) as exc:
                raise HTTPException(502, "SMS service unavailable") from exc
