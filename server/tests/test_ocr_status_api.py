import pytest
from fastapi.testclient import TestClient

from server.app.db import Database
from server.app.main import create_app
from sidecar import ocr_worker


@pytest.fixture(autouse=True)
def default_prewarm_setting(monkeypatch):
    monkeypatch.delenv("INKOS_OCR_PREWARM", raising=False)


def test_ocr_status_in_local_mode(monkeypatch):
    status = {
        "requestedDevice": "auto",
        "availableProviders": ["DmlExecutionProvider", "CPUExecutionProvider"],
        "activeProviders": {"pix2text": ["DmlExecutionProvider", "CPUExecutionProvider"]},
        "primaryFormulaEngine": "pix2text",
    }
    monkeypatch.setattr(ocr_worker, "get_runtime_status", lambda: status)

    with TestClient(create_app(Database("sqlite:///:memory:"), require_auth=False)) as client:
        response = client.get("/api/ocr/status")

    assert response.status_code == 200
    assert response.json() == status


def test_ocr_status_uses_owner_authentication(monkeypatch):
    monkeypatch.setattr(ocr_worker, "get_runtime_status", lambda: {"activeProviders": {}})

    with TestClient(create_app(Database("sqlite:///:memory:"), require_auth=True)) as client:
        response = client.get("/api/ocr/status")
        assert response.status_code == 401
        assert response.headers["WWW-Authenticate"] == "Bearer"

        account = client.post("/api/auth/register", json={"username": "ocr-user", "password": "ocr-password"})
        assert account.status_code == 201
        headers = {"Authorization": f"Bearer {account.json()['access_token']}"}
        assert client.get("/api/ocr/status", headers=headers).status_code == 200


@pytest.mark.parametrize("setting", [None, "0", "1", "true", "YES"])
def test_ocr_prewarm_is_opt_in(monkeypatch, setting):
    if setting is not None:
        monkeypatch.setenv("INKOS_OCR_PREWARM", setting)
    loaded = []
    monkeypatch.setattr(ocr_worker, "load_engine", loaded.append)

    expected = ["pix2text"] if setting in {"1", "true", "YES"} else []
    with TestClient(create_app(Database("sqlite:///:memory:"), require_auth=False)) as client:
        assert loaded == expected
        assert client.get("/health").json() == {"status": "ok", "server_version": "0.9.0", "api_version": "1"}


def test_health_is_available_if_ocr_prewarm_fails(monkeypatch, caplog):
    def unavailable(_engine):
        raise ImportError("Missing optional OCR dependency")

    monkeypatch.setenv("INKOS_OCR_PREWARM", "1")
    monkeypatch.setattr(ocr_worker, "load_engine", unavailable)
    with TestClient(create_app(Database("sqlite:///:memory:"), require_auth=False)) as client:
        assert client.get("/health").json() == {"status": "ok", "server_version": "0.9.0", "api_version": "1"}

    assert "OCR prewarm failed" in caplog.text
