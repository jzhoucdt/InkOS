import json

import httpx
import pytest
from fastapi.testclient import TestClient

from server.app.auth import captcha
from server.app.db import Database
from server.app.main import create_app


LIFEOS_ID_URL = "https://identity.example.test"
CAPTCHA_CONFIG_PATH = "/api/auth/captcha-config"
SMS_PATH = "/api/auth/sms/send-code"
DEFAULT_CONFIG = {
    "captcha_enabled": False, "captcha_prefix": None, "captcha_scene_id": None, "captcha_region": "cn",
    "enabled": False, "prefix": None, "scene_id": None, "region": "cn",
}
ENABLED_CONFIG = {
    "captcha_enabled": True, "captcha_prefix": "public-prefix", "captcha_scene_id": "public-scene",
    "captcha_region": "sgp", "enabled": True, "prefix": "public-prefix", "scene_id": "public-scene",
    "region": "sgp",
}


@pytest.fixture
def app_client(tmp_path, monkeypatch):
    for name in (
        "LIFEOS_ID_BASE_URL", "OIDC_ISSUER", "ALIYUN_CAPTCHA_ENABLED", "ALIYUN_CAPTCHA_PREFIX",
        "ALIYUN_CAPTCHA_SCENE_ID", "ALIYUN_CAPTCHA_REGION",
    ):
        monkeypatch.delenv(name, raising=False)

    def make_client(handler):
        db = Database(f"sqlite:///{tmp_path / 'captcha.sqlite3'}")
        return TestClient(create_app(db, require_auth=True, lifeos_id_transport=httpx.MockTransport(handler)))

    return make_client


def unexpected_request(request):
    pytest.fail(f"Unexpected outbound request: {request.method} {request.url}")


def test_standalone_config_is_disabled_on_both_paths(app_client):
    with app_client(unexpected_request) as client:
        for path in (CAPTCHA_CONFIG_PATH, "/api/v1/auth/captcha-config"):
            response = client.get(path)
            assert response.status_code == 200
            assert response.json() == DEFAULT_CONFIG
        assert client.post(SMS_PATH, json={"phone": "+15555550123"}).status_code == 404


@pytest.mark.parametrize("flag, enabled", [("true", True), ("false", False)])
def test_explicit_captcha_config_overrides_upstream(app_client, monkeypatch, flag, enabled):
    for key, value in {
        "LIFEOS_ID_BASE_URL": LIFEOS_ID_URL,
        "ALIYUN_CAPTCHA_ENABLED": flag,
        "ALIYUN_CAPTCHA_PREFIX": "public-prefix",
        "ALIYUN_CAPTCHA_SCENE_ID": "public-scene",
        "ALIYUN_CAPTCHA_REGION": "sgp",
    }.items():
        monkeypatch.setenv(key, value)

    with app_client(unexpected_request) as client:
        response = client.get(CAPTCHA_CONFIG_PATH)
        assert response.status_code == 200
        assert response.json() == {**ENABLED_CONFIG, "enabled": enabled, "captcha_enabled": enabled}


def test_lifeos_id_captcha_config_is_filtered_and_cached_across_aliases(app_client, monkeypatch):
    monkeypatch.setenv("LIFEOS_ID_BASE_URL", LIFEOS_ID_URL + "/")
    monkeypatch.setenv("OIDC_ISSUER", "https://oidc.example.test")
    requests = []
    clock = [10.0]
    monkeypatch.setattr(captcha, "monotonic", lambda: clock[0])

    def upstream(request):
        requests.append(request)
        assert request.method == "GET"
        assert str(request.url) == LIFEOS_ID_URL + "/api/id/config"
        assert request.extensions["timeout"] == {"connect": 3.0, "read": 5.0, "write": 3.0, "pool": 3.0}
        data = {key: value for key, value in ENABLED_CONFIG.items() if key.startswith("captcha_")}
        return httpx.Response(200, json={**data, "unrelated": "ignored"})

    with app_client(upstream) as client:
        assert client.get(CAPTCHA_CONFIG_PATH).json() == ENABLED_CONFIG
        clock[0] += 59.0
        assert client.get("/api/v1/auth/captcha-config").json() == ENABLED_CONFIG
        assert len(requests) == 1
        clock[0] += 1.0
        assert client.get(CAPTCHA_CONFIG_PATH).json() == ENABLED_CONFIG
        assert len(requests) == 2


def test_lifeos_id_captcha_config_can_use_oidc_issuer_origin(app_client, monkeypatch):
    monkeypatch.setenv("OIDC_ISSUER", LIFEOS_ID_URL + "/oidc")

    def upstream(request):
        assert str(request.url) == LIFEOS_ID_URL + "/api/id/config"
        return httpx.Response(200, json={"captcha_enabled": True})

    with app_client(upstream) as client:
        assert client.get(CAPTCHA_CONFIG_PATH).json() == {**DEFAULT_CONFIG, "enabled": True, "captcha_enabled": True}
        assert client.post(SMS_PATH, json={"phone": "+15555550123"}).status_code == 404


@pytest.mark.parametrize("failure", ["timeout", "http_error", "invalid_json", "unrelated_json"])
def test_upstream_failure_disables_captcha(app_client, monkeypatch, failure):
    monkeypatch.setenv("LIFEOS_ID_BASE_URL", LIFEOS_ID_URL)

    def upstream(request):
        if failure == "timeout":
            raise httpx.ReadTimeout("test timeout", request=request)
        if failure == "http_error":
            return httpx.Response(503)
        if failure == "invalid_json":
            return httpx.Response(200, text="invalid JSON")
        return httpx.Response(200, json={"enabled": True})

    with app_client(upstream) as client:
        response = client.get(CAPTCHA_CONFIG_PATH)
        assert response.status_code == 200
        assert response.json() == DEFAULT_CONFIG


@pytest.mark.parametrize("status", [200, 429])
def test_sms_proxy_passes_captcha_verify_param_verbatim(app_client, monkeypatch, status):
    monkeypatch.setenv("LIFEOS_ID_BASE_URL", LIFEOS_ID_URL)
    payload = {
        "phone": "+15555550123", "purpose": "register", "invite_code": "invite",
        "captcha_verify_param": '  {"proof":"a+b/==\u2603"}\n',
    }
    upstream_body = {"success": status == 200}

    def upstream(request):
        assert request.method == "POST"
        assert str(request.url) == LIFEOS_ID_URL + "/api/id/sms/send-code"
        assert json.loads(request.content) == payload
        headers = {"Retry-After": "30"} if status == 429 else {}
        return httpx.Response(status, json=upstream_body, headers=headers)

    with app_client(upstream) as client:
        response = client.post(SMS_PATH, json=payload)
        assert response.status_code == status
        assert response.json() == upstream_body
        assert response.headers.get("Retry-After") == ("30" if status == 429 else None)
