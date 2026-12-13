import pytest
from fastapi.testclient import TestClient

from server.app.db import Database
from server.app.main import create_app
from sidecar import ocr_worker


@pytest.fixture
def client(monkeypatch):
    monkeypatch.delenv("INKOS_REQUIRE_AUTH", raising=False)
    monkeypatch.delenv("INKOS_ALLOWED_ORIGINS", raising=False)
    monkeypatch.delenv("INKOS_OCR_SECRET", raising=False)
    monkeypatch.delenv("INKOS_OCR_PREWARM", raising=False)
    with TestClient(create_app(Database("sqlite:///:memory:"))) as test_client:
        yield test_client


def test_ocr_passes_formula_options_and_returns_evaluation(client, monkeypatch):
    request = {
        "clusterId": "formula-1",
        "engine": "rapid-latex-ocr",
        "mode": "formula",
        "imageBase64": "data:image/png;base64,AA==",
        "evaluate": True,
    }
    evaluated = {"exact": "124/3", "numeric": "41.333333"}
    latex = r"\int_{1}^{5} x^{2} dx ="

    def recognize(options):
        assert options == request
        return {"text": latex, "latex": latex, "evaluated": evaluated, "evalStatus": "ok", "evalError": None}

    monkeypatch.setattr(ocr_worker, "recognize", recognize)
    response = client.post("/api/ocr", json=request)
    assert response.status_code == 200
    assert response.json() == {
        "clusterId": "formula-1",
        "engine": "rapid-latex-ocr",
        "text": latex,
        "latex": latex,
        "available": True,
        "evaluated": evaluated,
        "evalStatus": "ok",
        "evalError": None,
    }


@pytest.mark.parametrize("status", ["timeout", "unsolvable", "syntax_error"])
def test_ocr_passes_evaluation_failures_without_evaluated_result(client, monkeypatch, status):
    latex = r"\int_0^1 \frac{1}{x} dx"
    error = "暂无法求得该算式的值"
    monkeypatch.setattr(ocr_worker, "recognize", lambda _options: {
        "text": latex, "latex": latex, "evalStatus": status, "evalError": error,
    })

    response = client.post("/api/ocr", json={
        "clusterId": "formula-1", "mode": "formula", "imageBase64": "AA==", "evaluate": True,
    })

    assert response.status_code == 200
    assert response.json() == {
        "clusterId": "formula-1", "engine": "rapidocr", "text": latex, "latex": latex,
        "available": True, "evalStatus": status, "evalError": error,
    }


def test_ocr_evaluation_reports_no_formula_when_backend_is_unavailable(client, monkeypatch):
    def recognize(_options):
        raise FileNotFoundError("Missing OCR model")

    monkeypatch.setattr(ocr_worker, "recognize", recognize)
    response = client.post("/api/ocr", json={
        "clusterId": "formula-1", "mode": "formula", "imageBase64": "AA==", "evaluate": True,
    })

    assert response.status_code == 200
    payload = response.json()
    assert payload["available"] is False
    assert "evaluated" not in payload
    assert payload["evalStatus"] == "syntax_error"
    assert payload["evalError"]


@pytest.mark.parametrize("origin", ["http://localhost:5173", "http://127.0.0.1:5173", "http://localhost:5174"])
def test_ocr_accepts_loopback_cors_preflight(client, origin):
    response = client.options(
        "/api/ocr",
        headers={
            "Origin": origin,
            "Access-Control-Request-Method": "POST",
            "Access-Control-Request-Headers": "authorization,content-type",
        },
    )
    assert response.status_code == 200
    assert response.headers["access-control-allow-origin"] == origin
    assert "OPTIONS" in response.headers["access-control-allow-methods"]


def test_math_eval_in_local_mode(client):
    response = client.post("/api/math/eval", json={"latex": "$1+1$"})
    assert response.status_code == 200
    assert response.json() == {"exact": "2", "numeric": "2", "evalStatus": "ok", "evalError": None}


def test_math_eval_returns_numeric_integral_approximation(client):
    response = client.post("/api/math/eval", json={"latex": r"\int_0^1 e^{-x^2} dx"})
    assert response.status_code == 200
    assert response.json() == {
        "exact": "0.746824", "numeric": "0.746824", "latex": r"\approx 0.746824",
        "approximate": True, "evalStatus": "ok", "evalError": None,
    }


@pytest.mark.parametrize(
    ("latex", "statuses"),
    [
        (r"\int_0^1 \frac{1}{x} dx", {"unsolvable"}),
        (r"\int_0^{100000} (x^2 + 2x) 5x \sin x \ln x \, dx", {"timeout", "unsolvable"}),
        (r"\int_{1}^{5}", {"syntax_error"}),
        ("", {"syntax_error"}),
        ("1" * 4097, {"syntax_error"}),
    ],
    ids=["divergent", "oscillatory", "incomplete", "empty", "too-long"],
)
def test_math_eval_returns_structured_errors(client, latex, statuses):
    response = client.post("/api/math/eval", json={"latex": latex})
    assert response.status_code == 200
    payload = response.json()
    assert payload["exact"] is None
    assert payload["numeric"] is None
    assert payload["evalStatus"] in statuses
    assert payload["evalError"]


def test_math_eval_requires_bearer_in_auth_mode():
    with TestClient(create_app(Database("sqlite:///:memory:"), require_auth=True)) as client:
        response = client.post("/api/math/eval", json={"latex": "1+1"})
    assert response.status_code == 401
    assert response.headers["WWW-Authenticate"] == "Bearer"
