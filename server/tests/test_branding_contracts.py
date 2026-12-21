"""Regression and integration tests for Folven Canvas branding unification and frozen contracts."""

import base64
import hashlib
import hmac
import json
import logging
import os
import time

from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from fastapi.testclient import TestClient
import pytest

from server.app import access_guard, config, pptx_converter, share_rooms
from server.app.auth.oidc import _redirect as oidc_redirect
from server.app.compute.providers.cloud_api import CloudAPIProvider
from server.app.compute.providers.local_gpu import LocalGPUProvider
from server.app.db import Database
from server.app.env import get_env, get_env_bool, get_env_float, get_env_int, reset_deprecation_warnings
from server.app.integrations import crypto
from server.app.main import create_app
from server.app.services.collab_policy import public_anon_share_allowed
from server.app.storage.base import storage_prefix


@pytest.fixture(autouse=True)
def _reset_env_warnings():
    reset_deprecation_warnings()
    yield
    reset_deprecation_warnings()


class TestEnvDualReadCompatibility:
    def test_folven_takes_precedence_over_inkos(self, monkeypatch, caplog):
        monkeypatch.setenv("FOLVEN_OCR_SECRET", "new-secret")
        monkeypatch.setenv("INKOS_OCR_SECRET", "old-secret")
        with caplog.at_level(logging.WARNING, logger="server.app.env"):
            assert get_env("OCR_SECRET") == "new-secret"
        assert not caplog.records

    def test_falls_back_to_inkos_with_one_time_deprecation_warning(self, monkeypatch, caplog):
        monkeypatch.delenv("FOLVEN_CANONICAL_ORIGIN", raising=False)
        monkeypatch.setenv("INKOS_CANONICAL_ORIGIN", "https://legacy.example.test")
        with caplog.at_level(logging.WARNING, logger="server.app.env"):
            assert get_env("CANONICAL_ORIGIN") == "https://legacy.example.test"
            assert get_env("CANONICAL_ORIGIN") == "https://legacy.example.test"
        warnings = [r for r in caplog.records if "INKOS_CANONICAL_ORIGIN" in r.message]
        assert len(warnings) == 1
        assert "FOLVEN_CANONICAL_ORIGIN" in warnings[0].message

    def test_returns_default_when_neither_set(self, monkeypatch):
        monkeypatch.delenv("FOLVEN_SIGNUP_MODE", raising=False)
        monkeypatch.delenv("INKOS_SIGNUP_MODE", raising=False)
        assert get_env("SIGNUP_MODE", "open") == "open"
        assert get_env_bool("REQUIRE_AUTH", False) is False
        assert get_env_int("AUTH_RATE_LIMIT", 20) == 20
        assert get_env_float("MEDIA_GC_GRACE_HOURS", 24.0) == 24.0

    @pytest.mark.parametrize(
        "suffix,folven_val,inkos_val,reader",
        [
            ("DB_POOL_SIZE", "12", "6", lambda: config.positive_int_env("FOLVEN_DB_POOL_SIZE", 8)),
            ("MAX_FILE_BYTES", "2048", "1024", access_guard.configured_max_upload_bytes),
            ("OCR_RATE_LIMIT_PER_MIN", "50", "10", lambda: access_guard.SlidingWindowRateLimiter().limit),
            ("PPTX_MAX_BYTES", "4096", "2048", pptx_converter.max_upload_bytes),
            ("PPTX_TIMEOUT", "45", "15", pptx_converter.conversion_timeout),
            ("PPTX_CONVERTER_SECRET", "s-new", "s-old", pptx_converter.upstream_secret),
            ("SHARE_SIGNED_URL_TTL_SECONDS", "90", "30", share_rooms.share_signed_url_ttl_seconds),
            ("ALLOW_PUBLIC_ANON_SHARE", "false", "true", public_anon_share_allowed),
            ("STORAGE_KEY_PREFIX", "custom-folven", "custom-inkos", storage_prefix),
            ("CLOUD_OCR_MODEL", "qwen-new", "qwen-old", lambda: CloudAPIProvider()._ocr_model),
            ("LOCAL_GPU_URL", "https://gpu.folven.test", "https://gpu.inkos.test", lambda: LocalGPUProvider()._url),
        ],
    )
    def test_migrated_server_env_vars_precedence_and_fallback(
        self, monkeypatch, suffix, folven_val, inkos_val, reader
    ):
        monkeypatch.delenv("MAX_UPLOAD_BYTES", raising=False)
        monkeypatch.delenv("ALLOW_PUBLIC_ANON_SHARE", raising=False)
        monkeypatch.delenv("SHARE_SIGNED_URL_TTL_SECONDS", raising=False)

        # Fallback to INKOS_*
        monkeypatch.delenv(f"FOLVEN_{suffix}", raising=False)
        monkeypatch.setenv(f"INKOS_{suffix}", inkos_val)
        fallback_result = reader()

        # FOLVEN_* overrides INKOS_*
        monkeypatch.setenv(f"FOLVEN_{suffix}", folven_val)
        primary_result = reader()

        assert primary_result != fallback_result

    def test_main_endpoints_read_folven_and_inkos_env_vars(self, monkeypatch):
        monkeypatch.delenv("FOLVEN_CANONICAL_ORIGIN", raising=False)
        monkeypatch.setenv("INKOS_CANONICAL_ORIGIN", "https://inkos-origin.example.test")
        monkeypatch.delenv("FOLVEN_SIGNUP_MODE", raising=False)
        monkeypatch.setenv("INKOS_SIGNUP_MODE", "closed")
        app = create_app(Database("sqlite:///:memory:"))
        with TestClient(app) as client:
            assert client.get("/health").json()["canonical_origin"] == "https://inkos-origin.example.test"
            assert client.get("/api/auth/config").json()["signup_mode"] == "closed"

            monkeypatch.setenv("FOLVEN_CANONICAL_ORIGIN", "https://folven-origin.example.test")
            monkeypatch.setenv("FOLVEN_SIGNUP_MODE", "open")
            assert client.get("/health").json()["canonical_origin"] == "https://folven-origin.example.test"
            assert client.get("/api/auth/config").json()["signup_mode"] == "open"


class TestDualHeadersAndCors:
    def test_cors_preflight_allows_and_exposes_both_folven_and_inkos_headers(self):
        app = create_app(Database("sqlite:///:memory:"), ocr_secret="top-secret")
        with TestClient(app) as client:
            for requested in (
                "x-folven-ocr-secret,x-folven-share-token,x-folven-share-session",
                "x-inkos-ocr-secret,x-inkos-share-token,x-inkos-share-session",
            ):
                response = client.options(
                    "/api/ocr",
                    headers={
                        "Origin": "http://localhost:5173",
                        "Access-Control-Request-Method": "POST",
                        "Access-Control-Request-Headers": requested,
                    },
                )
                assert response.status_code == 200
                allowed = response.headers["access-control-allow-headers"].lower()
                for header in requested.split(","):
                    assert header in allowed

            health_response = client.get("/health", headers={"Origin": "http://localhost:5173"})
            exposed = health_response.headers["access-control-expose-headers"].lower()
            for header in (
                "x-folven-converter",
                "x-inkos-converter",
                "x-folven-error-code",
                "x-inkos-error-code",
            ):
                assert header in exposed

    def test_ocr_secret_accepts_both_x_folven_and_x_inkos_headers(self):
        app = create_app(Database("sqlite:///:memory:"), ocr_secret="dual-secret")
        with TestClient(app) as client:
            # Missing secret is rejected
            r_missing = client.post("/api/math/eval", json={"expression": "1+1"})
            assert r_missing.status_code == 403

            # X-Folven-OCR-Secret is accepted
            r_folven = client.post(
                "/api/math/eval",
                json={"expression": "1+1"},
                headers={"X-Folven-OCR-Secret": "dual-secret"},
            )
            assert r_folven.status_code != 403

            # Legacy X-InkOS-OCR-Secret is accepted
            r_inkos = client.post(
                "/api/math/eval",
                json={"expression": "1+1"},
                headers={"X-InkOS-OCR-Secret": "dual-secret"},
            )
            assert r_inkos.status_code != 403

    def test_oidc_redirect_accepts_both_folven_canvas_and_inkos_schemes(self):
        configured = "https://canvas.example.test/auth/oidc/callback"
        assert oidc_redirect("folven-canvas://auth/callback", configured) == "folven-canvas://auth/callback"
        assert oidc_redirect("inkos://auth/callback", configured) == "inkos://auth/callback"


class TestFrozenContractsRegression:
    def test_legacy_v1_crypto_decryption_and_hmac_verification(self, monkeypatch):
        raw_secret = "frozen-v1-test-secret"
        monkeypatch.setenv("FOLVEN_INTEGRATION_SECRET", raw_secret)
        monkeypatch.delenv("INKOS_INTEGRATION_SECRET", raising=False)

        # Encrypt using the exact frozen v1 AES-GCM domain prefix
        aes_key = hashlib.sha256(b"inkos-integration-aesgcm-v1:" + raw_secret.encode("utf-8")).digest()
        nonce = b"0123456789ab"
        payload = {"access_token": "tok-123", "refresh_token": "ref-456"}
        encrypted = AESGCM(aes_key).encrypt(nonce, json.dumps(payload).encode("utf-8"), None)
        legacy_ciphertext = "v1:" + base64.urlsafe_b64encode(nonce + encrypted).decode("ascii")

        assert crypto.decrypt_json(legacy_ciphertext) == payload

        # Sign using the exact frozen v1 HMAC domain prefix
        hmac_key = hashlib.sha256(b"inkos-integration-hmac-v1:" + raw_secret.encode("utf-8")).digest()
        body = {"uid": "u1", "purpose": "baidu_oauth", "exp": int(time.time()) + 300}
        encoded = base64.urlsafe_b64encode(
            json.dumps(body, separators=(",", ":"), sort_keys=True).encode("utf-8")
        ).rstrip(b"=")
        sig = hmac.new(hmac_key, encoded, hashlib.sha256).digest()
        legacy_token = encoded.decode("ascii") + "." + base64.urlsafe_b64encode(sig).rstrip(b"=").decode("ascii")

        verified = crypto.verify_token("baidu_oauth", legacy_token)
        assert verified["uid"] == "u1"

    def test_cloud_storage_db_preserves_dailyos_actor_quota_and_purge(self):
        db = Database("sqlite:///:memory:")
        db.initialize()
        try:
            # Verify dailyos: actor normalization includes both bare and dailyos:-prefixed owner keys
            assert db.owner_keys("alice") == ("alice", "dailyos:alice")
            assert db.owner_keys("dailyos:alice") == ("alice", "dailyos:alice")

            # Verify internal_storage_usage and owner_storage_summary preserve inkos_used_bytes
            usage = db.internal_storage_usage("dailyos:alice")
            assert "inkos_used_bytes" in usage
            assert usage["inkos_used_bytes"] == 0

            summary = db.owner_storage_summary("dailyos:alice")
            assert "inkos_used_bytes" in summary

            # Verify purge_inkos cleans up shared dailyos_profiles rows for dailyos: actors
            with db.transaction() as run:
                run("CREATE TABLE dailyos_profiles (account_id TEXT PRIMARY KEY)")
                run("INSERT INTO dailyos_profiles (account_id) VALUES (?)", ("dailyos:alice",))

            purged = db.purge_inkos("dailyos:alice")
            assert isinstance(purged, dict)
            assert purged["purged"] is True
            with db.transaction() as run:
                remaining = run(
                    "SELECT COUNT(*) AS cnt FROM dailyos_profiles WHERE account_id = ?",
                    ("dailyos:alice",),
                ).fetchone()["cnt"]
            assert remaining == 0
        finally:
            db.close()
