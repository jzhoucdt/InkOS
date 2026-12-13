import pytest
from fastapi.testclient import TestClient

from server.app.db import Database
from server.app.main import create_app
from sidecar import ocr_worker


IMAGE_BASE64 = (
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg=="
)
REQUEST = {"clusterId": "math-1", "imageBase64": IMAGE_BASE64}


@pytest.fixture
def client():
    with TestClient(create_app(Database("sqlite:///:memory:"), require_auth=False)) as test_client:
        yield test_client


@pytest.mark.parametrize("engine", [None, "pix2text"])
def test_ocr_request(client, monkeypatch, engine):
    expected_engine = engine or "rapidocr"

    def recognize(request):
        assert request == {**REQUEST, "engine": expected_engine}
        if expected_engine == "pix2text":
            return {"text": "2 + 3", "latex": "2+3"}
        return {"text": "2 + 3"}

    monkeypatch.setattr(ocr_worker, "recognize", recognize)
    body = {**REQUEST, "engine": engine} if engine else REQUEST
    response = client.post("/api/ocr", json=body)
    assert response.status_code == 200
    assert response.json() == {"clusterId": "math-1", "engine": expected_engine, "text": "2 + 3",
                               "latex": "2+3" if engine else None, "available": True}


@pytest.mark.parametrize("error", [ModuleNotFoundError, FileNotFoundError])
def test_ocr_reports_unavailable_without_models_or_dependencies(client, monkeypatch, error):
    def recognize(_request):
        raise error("Missing optional OCR dependency")

    monkeypatch.setattr(ocr_worker, "recognize", recognize)
    response = client.post("/api/ocr", json={**REQUEST, "engine": "pix2text"})
    assert response.status_code == 200
    assert response.json() == {"clusterId": "math-1", "engine": "pix2text", "text": "", "latex": None,
                               "available": False, "detail": "OCR backend dependency not installed"}


@pytest.mark.parametrize("missing_pillow", [False, True])
def test_invalid_base64(client, monkeypatch, missing_pillow):
    if missing_pillow:
        def decode_png(_encoded):
            raise ModuleNotFoundError("No module named 'PIL'")

        monkeypatch.setattr(ocr_worker, "decode_png", decode_png)
    response = client.post("/api/ocr", json={**REQUEST, "imageBase64": "not valid base64!"})
    assert response.status_code == 422
    assert response.json()["detail"].startswith("Invalid OCR image")


def test_ocr_requires_valid_bearer_token(monkeypatch):
    monkeypatch.setattr(ocr_worker, "recognize", lambda _request: {"text": "2 + 3"})
    with TestClient(create_app(Database("sqlite:///:memory:"), require_auth=True)) as client:
        response = client.post("/api/ocr", json=REQUEST)
        assert response.status_code == 401
        assert response.headers["WWW-Authenticate"] == "Bearer"
        response = client.post("/api/ocr", json=REQUEST, headers={"Authorization": "Bearer invalid"})
        assert response.status_code == 401

        account = client.post("/api/auth/register", json={"username": "ocr-user", "password": "ocr-password"})
        assert account.status_code == 201
        headers = {"Authorization": f"Bearer {account.json()['access_token']}"}
        response = client.post("/api/ocr", json=REQUEST, headers=headers)
        assert response.status_code == 200
        assert response.json()["available"] is True
