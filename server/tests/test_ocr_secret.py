import pytest
from fastapi.testclient import TestClient

from server.app.db import Database
from server.app.main import create_app
from sidecar import ocr_worker


@pytest.fixture
def make_client(monkeypatch):
    monkeypatch.delenv("INKOS_OCR_SECRET", raising=False)
    monkeypatch.delenv("INKOS_OCR_PREWARM", raising=False)
    monkeypatch.delenv("INKOS_ALLOWED_ORIGINS", raising=False)
    monkeypatch.setattr(ocr_worker, "get_runtime_status", lambda: {"engines": {}})
    monkeypatch.setattr(ocr_worker, "recognize", lambda _: {"text": "sample"})

    def build(**kwargs):
        return TestClient(create_app(Database("sqlite:///:memory:"), require_auth=False, **kwargs))

    return build


def test_ocr_status_without_configured_secret(make_client):
    with make_client() as client:
        response = client.get("/api/ocr/status")

    assert response.status_code == 200
    assert response.json() == {"engines": {}}


@pytest.mark.parametrize("path", ["/health", "/api/health"])
def test_health_without_header_when_secret_is_configured(make_client, monkeypatch, path):
    monkeypatch.setenv("INKOS_OCR_SECRET", "fixture-secret")

    with make_client() as client:
        response = client.get(path)

    assert response.status_code == 200
    assert response.json() == {"status": "ok", "server_version": "0.9.0", "api_version": "1"}


@pytest.mark.parametrize(
    ("method", "path", "body", "expected"),
    [
        (
            "POST", "/api/ocr", {"clusterId": "fixture", "imageBase64": "AA=="},
            {"clusterId": "fixture", "engine": "rapidocr", "text": "sample", "latex": None, "available": True},
        ),
        ("GET", "/api/ocr/status", None, {"engines": {}}),
        ("POST", "/api/math/eval", {"latex": "1+1"},
         {"exact": "2", "numeric": "2", "evalStatus": "ok", "evalError": None}),
    ],
)
def test_configured_secret_protects_ocr_and_math(make_client, monkeypatch, method, path, body, expected):
    monkeypatch.setenv("INKOS_OCR_SECRET", "  fixture-secret  ")
    request_options = {} if body is None else {"json": body}

    with make_client() as client:
        for headers in ({}, {"X-InkOS-OCR-Secret": "wrong-secret"}):
            response = client.request(method, path, headers=headers, **request_options)
            assert response.status_code == 403
            assert response.json() == {"detail": "Invalid OCR secret"}

        response = client.request(method, path, headers={"X-InkOS-OCR-Secret": "fixture-secret"}, **request_options)

    assert response.status_code == 200
    assert response.json() == expected


def test_explicit_ocr_secret_overrides_environment(make_client, monkeypatch):
    monkeypatch.setenv("INKOS_OCR_SECRET", "fixture-secret")

    with make_client(ocr_secret="") as client:
        assert client.get("/api/ocr/status").status_code == 200


def test_ocr_secret_header_allowed_by_cors(make_client):
    with make_client(ocr_secret="fixture-secret") as client:
        response = client.options(
            "/api/ocr",
            headers={
                "Origin": "http://localhost:5173",
                "Access-Control-Request-Method": "POST",
                "Access-Control-Request-Headers": "content-type,x-inkos-ocr-secret",
            },
        )

    assert response.status_code == 200
    assert "x-inkos-ocr-secret" in response.headers["access-control-allow-headers"].lower()


@pytest.mark.parametrize(
    ("latex", "expected"),
    [
        ("1 2 + 3 4", "46"),
        (r"\int_{1}^{5} x^{2} dx=", "124/3"),
        (r"\sin^2(x) + \cos^2(x)", "1"),
    ],
)
def test_math_eval_normalizes_latex_without_configured_secret(make_client, latex, expected):
    with make_client() as client:
        response = client.post("/api/math/eval", json={"latex": latex})

    assert response.status_code == 200
    assert response.json()["exact"] == expected
