from fastapi.testclient import TestClient
import importlib
from pathlib import Path
import sys

from server.app.db import Database
from server.app.main import create_app
from server.app import __main__ as server_cli
from server.app.api.collab import _contact, _find_local_member


def test_share_rooms_has_no_lifeos_id_trademark_text():
    source = (Path(__file__).parents[1] / "app" / "share_rooms.py").read_text(encoding="utf-8")
    assert "LifeOS ID" not in source  # folven-guard-ignore-cnipa


def test_auth_config_and_optional_canonical_origin(monkeypatch):
    monkeypatch.setenv("INKOS_CANONICAL_ORIGIN", "https://canvas.example.com")
    monkeypatch.setenv("INKOS_SIGNUP_MODE", "closed")
    with TestClient(create_app(Database("sqlite:///:memory:"))) as client:
        result = client.get("/api/auth/config").json()
        assert result["auth_mode"] == "password"
        assert result["signup_mode"] == "closed"
        assert result["needs_setup"] is True
        assert result["canonical_origin"] == "https://canvas.example.com"
        assert client.get("/api/health").json()["canonical_origin"] == "https://canvas.example.com"


def test_closed_signup_allows_bootstrap_only(monkeypatch):
    monkeypatch.setenv("INKOS_SIGNUP_MODE", "closed")
    with TestClient(create_app(Database("sqlite:///:memory:"))) as client:
        assert client.post("/api/auth/register", json={"username": "owner", "password": "long password"}).status_code == 201
        denied = client.post("/api/auth/register", json={"username": "other", "password": "long password"})
        assert denied.status_code == 403
        assert denied.json()["code"] == "SIGNUP_DISABLED"


def test_password_change_keeps_current_session_and_revokes_others():
    with TestClient(create_app(Database("sqlite:///:memory:"))) as client:
        payload = {"username": "owner", "password": "initial password"}
        first = client.post("/api/auth/register", json=payload).json()["access_token"]
        second = client.post("/api/auth/login", json=payload).json()["access_token"]
        headers = {"Authorization": f"Bearer {first}"}
        changed = client.post("/api/auth/change-password", headers=headers,
                              json={"currentPassword": payload["password"], "newPassword": "replacement password"})
        assert changed.status_code == 200
        sessions = client.get("/api/auth/sessions", headers=headers).json()["sessions"]
        assert len(sessions) == 1 and sessions[0]["current"] is True
        assert client.get("/api/auth/me", headers={"Authorization": f"Bearer {second}"}).status_code == 401
        assert client.post("/api/auth/login", json={"username": "owner", "password": "replacement password"}).status_code == 200


def test_cli_reset_password_and_plain_username_collaborator_lookup(monkeypatch, tmp_path):
    database_path = tmp_path / "sync.db"
    monkeypatch.setenv("INKOS_DB_PATH", str(database_path))
    monkeypatch.setenv("INKOS_DATA_DIR", str(tmp_path))
    db = Database()
    with TestClient(create_app(db)) as client:
        owner = client.post("/api/auth/register", json={"username": "owner", "password": "initial password"})
        target = client.post("/api/auth/register", json={"username": "local-member", "password": "initial password"})
        assert owner.status_code == 201 and target.status_code == 201
        contact, _masked = _contact(" Local-Member ")
        assert _find_local_member(db, contact)["id"] == db.get_account("local-member")["id"]
        monkeypatch.setattr(sys, "argv", ["server.app", "reset-password", "owner", "--password", "replacement password"])
        assert server_cli.main() == 0
        assert client.post("/api/auth/login", json={"username": "owner", "password": "initial password"}).status_code == 401
        assert client.post("/api/auth/login", json={"username": "owner", "password": "replacement password"}).status_code == 200


def test_short_registration_password_is_rejected():
    with TestClient(create_app(Database("sqlite:///:memory:"))) as client:
        response = client.post("/api/auth/register", json={"username": "owner", "password": "short"})
        assert response.status_code == 422


def test_auth_rate_limit_returns_retry_after(monkeypatch):
    monkeypatch.setenv("INKOS_AUTH_RATE_LIMIT", "1")
    with TestClient(create_app(Database("sqlite:///:memory:"))) as client:
        assert client.post("/api/auth/register", json={"username": "owner", "password": "long password"}).status_code == 201
        limited = client.post("/api/auth/login", json={"username": "owner", "password": "long password"})
        assert limited.status_code == 429
        assert int(limited.headers["Retry-After"]) > 0


def test_auth_session_delete_is_scoped_to_current_account():
    with TestClient(create_app(Database("sqlite:///:memory:"))) as client:
        first_token = client.post("/api/auth/register", json={
            "username": "owner", "password": "initial password",
        }).json()["access_token"]
        second_token = client.post("/api/auth/login", json={
            "username": "owner", "password": "initial password",
        }).json()["access_token"]
        other_token = client.post("/api/auth/register", json={
            "username": "other", "password": "initial password",
        }).json()["access_token"]
        owner_headers = {"Authorization": f"Bearer {first_token}"}
        sessions = client.get("/api/auth/sessions", headers=owner_headers).json()["sessions"]
        target = next(row["tokenHash"] for row in sessions if not row["current"])
        assert client.delete(f"/api/auth/sessions/{target}", headers={"Authorization": f"Bearer {other_token}"}).status_code == 404
        assert client.delete(f"/api/auth/sessions/{target}", headers=owner_headers).status_code == 200
        assert client.get("/api/auth/me", headers={"Authorization": f"Bearer {second_token}"}).status_code == 401


def test_integration_secret_persists_across_reload(monkeypatch, tmp_path):
    monkeypatch.delenv("INKOS_INTEGRATION_SECRET", raising=False)
    monkeypatch.delenv("INTERNAL_SERVICE_TOKEN", raising=False)
    monkeypatch.delenv("BAIDU_NETDISK_SECRET_KEY", raising=False)
    monkeypatch.setenv("INKOS_DATA_DIR", str(tmp_path))
    from server.app.integrations import crypto

    encrypted = crypto.encrypt_secret({"token": "kept"})
    secret_path = tmp_path / ".integration_secret"
    assert secret_path.exists()
    importlib.reload(crypto)
    assert crypto.decrypt_secret(encrypted) == {"token": "kept"}
