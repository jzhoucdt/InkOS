import asyncio
import json
import secrets
import time

from fastapi.testclient import TestClient
import httpx
import pytest

from server.app.compute.base import ASRRequest, OCRRequest, ProviderUnavailableError
from server.app.compute.providers.cloud_api import CloudAPIProvider
from server.app.compute.providers.local_gpu import LocalGPUProvider
from server.app.compute.queue import build_compute_queue_from_env
from server.app.db import Database
from server.app.main import create_app
from server.tests.test_share_rooms import assert_private, create_share, seed_workspace


IMAGE = {"imageBase64": "YQ==", "clusterId": "cluster"}
AUDIO = {"audioUrl": "https://media.example/recording.wav", "language": "zh"}


@pytest.fixture(autouse=True)
def compute_env(monkeypatch):
    for key in (
        "INKOS_COMPUTE_PROVIDER", "INKOS_COMPUTE_OVERFLOW_TO_CLOUD", "INKOS_OCR_SECRET",
        "INKOS_LOCAL_GPU_ENABLED", "INKOS_LOCAL_GPU_MAX_CONCURRENCY", "INKOS_LOCAL_GPU_TIMEOUT_S",
        "INKOS_CLOUD_API_BASE_URL", "INKOS_CLOUD_TIMEOUT_S", "INKOS_CLOUD_OCR_MODEL",
        "INKOS_CLOUD_ASR_MODEL", "DASHSCOPE_API_KEY",
    ):
        monkeypatch.delenv(key, raising=False)
    monkeypatch.setenv("INKOS_LOCAL_GPU_URL", "https://gpu.example/worker/")
    monkeypatch.setenv("INKOS_LOCAL_GPU_API_KEY", secrets.token_hex())
    monkeypatch.setenv("INKOS_CLOUD_API_KEY", secrets.token_hex())


def unexpected(request):
    pytest.fail(f"Unexpected call to {request.url.path}")


def client_for(local=unexpected, cloud=unexpected, write_back=None, **kwargs):
    queue = build_compute_queue_from_env(
        local=LocalGPUProvider(transport=httpx.MockTransport(local)),
        cloud=CloudAPIProvider(transport=httpx.MockTransport(cloud)),
        write_back=write_back,
    )
    app = create_app(Database("sqlite:///:memory:"), compute_queue=queue, **kwargs)
    return TestClient(app)


def submit(client, task="ocr", headers=None):
    body = IMAGE if task == "ocr" else AUDIO
    response = client.post(f"/api/compute/{task}", json=body, headers=headers)
    assert response.status_code == 202
    receipt = response.json()
    assert set(receipt) == {"jobId", "status", "taskType", "requestedProvider"}
    assert receipt["status"] == "queued" and receipt["taskType"] == task
    return f"/api/compute/jobs/{receipt['jobId']}"


def wait_for_job(client, path, headers=None):
    deadline = time.monotonic() + 5
    while time.monotonic() < deadline:
        response = client.get(path, headers=headers)
        assert response.status_code == 200
        job = response.json()
        if job["status"] in {"succeeded", "failed"}:
            assert job["createdAt"] <= job["startedAt"] <= job["finishedAt"]
            assert "owner" not in job
            return job
        time.sleep(0.005)
    pytest.fail("Compute job did not finish")


def cloud_ocr(request):
    return httpx.Response(200, json={"choices": [{"message": {"content": "cloud"}}]})


@pytest.mark.parametrize("task,body", [("ocr", IMAGE), ("asr", AUDIO)])
def test_local_lifecycle_and_write_back(task, body, monkeypatch):
    monkeypatch.setenv("INKOS_COMPUTE_PROVIDER", "local-gpu")
    saved = []
    release = asyncio.Event()
    started = asyncio.Event()
    key = secrets.token_hex()
    monkeypatch.setenv("INKOS_LOCAL_GPU_API_KEY", key)

    def worker(request):
        assert request.url.path == f"/worker/{task}"
        assert request.headers["Authorization"] == f"Bearer {key}"
        assert json.loads(request.content) == body
        return httpx.Response(200, json={"text": "local", "metadata": {"duration": 5}})

    async def write_back(job):
        started.set()
        await release.wait()
        saved.append(job)

    with client_for(local=worker, write_back=write_back) as client:
        assert client.get("/api/compute/jobs/unknown").status_code == 404
        path = submit(client, task)
        client.portal.call(asyncio.wait_for, started.wait(), 3)
        running = client.get(path).json()
        assert running["status"] == "running" and running["finishedAt"] is None
        client.portal.call(release.set)
        job = wait_for_job(client, path)
        assert job["status"] == "succeeded" and job["error"] is None
        assert job["requestedProvider"] == job["providerUsed"] == "local-gpu"
        assert job["fallbackFrom"] is job["fallbackReason"] is None
        assert job["result"] == {"text": "local", "metadata": {"duration": 5}}
        assert len(saved) == 1 and saved[0].job_id == job["jobId"]
        assert saved[0].result.text == "local" and saved[0].status == "succeeded"


@pytest.mark.parametrize("failure", ["disabled", "offline", "timeout", "5xx", "busy", "unavailable"])
@pytest.mark.parametrize("mode", ["local-gpu", "auto"])
def test_overflow(monkeypatch, failure, mode):
    monkeypatch.setenv("INKOS_COMPUTE_PROVIDER", mode)
    if failure == "disabled":
        monkeypatch.setenv("INKOS_LOCAL_GPU_ENABLED", "false")

    def worker(request):
        assert failure != "disabled"
        if failure == "offline":
            raise httpx.ConnectError("unreachable")
        if failure == "timeout":
            raise httpx.ReadTimeout("timed out")
        if failure == "unavailable":
            return httpx.Response(200, json={"available": False})
        return httpx.Response(429 if failure == "busy" else 503)

    with client_for(worker, cloud_ocr) as client:
        job = wait_for_job(client, submit(client))
    assert job["requestedProvider"] == mode
    assert job["status"] == "succeeded" and job["providerUsed"] == "cloud-api"
    assert job["fallbackFrom"] == "local-gpu"
    assert job["fallbackReason"] == ("busy" if failure == "busy" else "unavailable")
    assert job["result"]["text"] == "cloud"


def test_capacity_is_shared_between_ocr_and_asr(monkeypatch):
    monkeypatch.setenv("INKOS_LOCAL_GPU_MAX_CONCURRENCY", "1")
    started = asyncio.Event()
    release = asyncio.Event()

    async def worker(request):
        started.set()
        await release.wait()
        return httpx.Response(200, json={"text": "local"})

    with client_for(worker, cloud_ocr) as client:
        first = submit(client, "asr")
        client.portal.call(asyncio.wait_for, started.wait(), 3)
        second = wait_for_job(client, submit(client))
        assert second["status"] == "succeeded" and second["providerUsed"] == "cloud-api"
        assert second["fallbackFrom"] == "local-gpu" and second["fallbackReason"] == "busy"
        client.portal.call(release.set)
        assert wait_for_job(client, first)["providerUsed"] == "local-gpu"
        assert wait_for_job(client, submit(client))["providerUsed"] == "local-gpu"


@pytest.mark.parametrize("status,overflow", [(503, "false"), (429, "false"), (422, "true")])
def test_no_cloud_on_disabled_overflow_or_rejected_input(monkeypatch, status, overflow):
    monkeypatch.setenv("INKOS_COMPUTE_OVERFLOW_TO_CLOUD", overflow)
    monkeypatch.setenv("INKOS_COMPUTE_PROVIDER", "local-gpu")
    with client_for(local=lambda request: httpx.Response(status)) as client:
        job = wait_for_job(client, submit(client))
    assert job["status"] == "failed" and job["error"]
    assert job["providerUsed"] == "local-gpu" and job["fallbackFrom"] is None


def test_cloud_ocr_payload_and_key_precedence(monkeypatch):
    monkeypatch.setenv("INKOS_COMPUTE_PROVIDER", "cloud-api")
    monkeypatch.setenv("INKOS_CLOUD_API_BASE_URL", "https://gateway.example/compatible-mode/v1/")
    monkeypatch.setenv("DASHSCOPE_API_KEY", secrets.token_hex())
    key = secrets.token_hex()
    monkeypatch.setenv("INKOS_CLOUD_API_KEY", key)

    def cloud(request):
        assert request.url == "https://gateway.example/compatible-mode/v1/chat/completions"
        assert request.headers["Authorization"] == f"Bearer {key}"
        payload = json.loads(request.content)
        assert payload["model"] == "qwen-vl-ocr"
        message, = payload["messages"]
        assert message["role"] == "user"
        image, prompt = message["content"]
        assert image == {"type": "image_url", "image_url": {"url": "data:image/png;base64,YQ=="}}
        assert prompt["type"] == "text" and prompt["text"]
        return httpx.Response(200, json={"choices": [{"message": {"content": [{"text": "first"}, {"text": "last"}]}}]})

    with client_for(cloud=cloud) as client:
        job = wait_for_job(client, submit(client))
    assert job["requestedProvider"] == job["providerUsed"] == "cloud-api"
    assert job["fallbackFrom"] is None and job["result"]["text"] == "first\nlast"


def test_paraformer_submission_poll_and_download(monkeypatch):
    key = secrets.token_hex()
    monkeypatch.delenv("INKOS_CLOUD_API_KEY")
    monkeypatch.setenv("DASHSCOPE_API_KEY", key)
    monkeypatch.delenv("INKOS_LOCAL_GPU_URL")
    transcript = "https://storage.example/out.json"

    def cloud(request):
        if request.url == transcript:
            assert "Authorization" not in request.headers
            return httpx.Response(200, json={"transcripts": [{"text": "one"}, {"text": "two"}]})
        assert request.headers["Authorization"] == f"Bearer {key}"
        if request.method == "POST":
            assert request.url.path == "/api/v1/services/audio/asr/transcription"
            assert request.headers["X-DashScope-Async"] == "enable"
            assert json.loads(request.content) == {
                "model": "paraformer-v2", "input": {"file_urls": [AUDIO["audioUrl"]]},
                "parameters": {"language_hints": ["zh"]},
            }
            return httpx.Response(200, json={"output": {"task_id": "abc", "task_status": "PENDING"}})
        assert request.url.path == "/api/v1/tasks/abc"
        return httpx.Response(200, json={"output": {
            "task_status": "SUCCEEDED",
            "results": [{"subtask_status": "SUCCEEDED", "transcription_url": transcript}],
        }})

    with client_for(cloud=cloud) as client:
        job = wait_for_job(client, submit(client, "asr"))
    assert job["providerUsed"] == "cloud-api" and job["fallbackFrom"] == "local-gpu"
    assert job["result"] == {"text": "one\ntwo", "metadata": {"model": "paraformer-v2", "taskId": "abc"}}


def test_missing_credentials(monkeypatch):
    monkeypatch.delenv("INKOS_CLOUD_API_KEY")
    provider = CloudAPIProvider(transport=httpx.MockTransport(unexpected))
    assert not provider.is_available()
    with pytest.raises(ProviderUnavailableError, match="Missing cloud API key"):
        asyncio.run(provider.run_asr(ASRRequest(**AUDIO)))
    with pytest.raises(ProviderUnavailableError, match="Missing cloud API key"):
        asyncio.run(provider.run_ocr(OCRRequest(**IMAGE)))


def test_auth_and_job_isolation(monkeypatch):
    secret = secrets.token_hex()
    monkeypatch.setenv("INKOS_OCR_SECRET", secret)
    accounts = {secrets.token_hex(): name for name in ("alice", "bob")}
    alice, bob = [
        {"X-InkOS-OCR-Secret": secret, "Authorization": f"Bearer {token}"} for token in accounts
    ]
    with client_for(
        local=lambda request: httpx.Response(200, json={"text": "ok"}),
        require_auth=True, resolve_bearer=accounts.get,
    ) as client:
        path = submit(client, headers=alice)
        for method, url, body in (
            ("POST", "/api/compute/ocr", IMAGE), ("POST", "/api/compute/asr", AUDIO), ("GET", path, None),
        ):
            assert client.request(method, url, json=body).status_code == 403
            response = client.request(method, url, json=body, headers={"X-InkOS-OCR-Secret": secret})
            assert response.status_code == 401
        assert client.get(path, headers=bob).status_code == 404
        assert wait_for_job(client, path, alice)["status"] == "succeeded"


def test_share_ocr_scope_and_polling():
    token = secrets.token_hex()
    owner = {"Authorization": f"Bearer {token}"}
    with client_for(
        local=lambda request: httpx.Response(200, json={"text": "ok"}),
        require_auth=True, resolve_bearer={token: "alice"}.get,
    ) as client:
        seed_workspace(client, headers=owner)
        share = create_share(client, headers=owner, allowMathOcr=True)
        guest = {"X-InkOS-Share-Token": share["token"]}
        path = submit(client, headers=guest)
        assert client.post("/api/compute/asr", headers=guest, json=AUDIO).status_code == 401
        assert client.get(path, headers=owner).status_code == 404
        assert client.get(submit(client, headers=owner), headers=guest).status_code == 404
        for _ in range(21):
            response = client.get(path, headers=guest)
            assert response.status_code == 200
            assert_private(response)
        assert wait_for_job(client, path, guest)["result"]["text"] == "ok"
        response = client.patch(
            "/api/shares/" + share["share"]["id"], json={"allowMathOcr": False}, headers=owner,
        )
        assert response.status_code == 200
        assert client.get(path, headers=guest).status_code == 403


def test_failed_write_back_is_terminal_and_private():
    detail = secrets.token_hex()

    async def fail(job):
        raise RuntimeError(detail)

    with client_for(local=lambda request: httpx.Response(200, json={"text": "ok"}), write_back=fail) as client:
        job = wait_for_job(client, submit(client))
    assert job["status"] == "failed" and job["result"] is None
    assert job["error"] and detail not in job["error"]
    assert job["fallbackFrom"] is None


def test_invalid_inputs():
    with client_for() as client:
        for body in ({}, {**IMAGE, "imageUrl": "https://media.example/a"}, {"imageUrl": "file:///tmp/a"}):
            assert client.post("/api/compute/ocr", json=body).status_code == 422
        assert client.post("/api/compute/asr", json={"audioUrl": ""}).status_code == 422


def test_shutdown_cancels_running_job():
    started = asyncio.Event()
    cancelled = asyncio.Event()

    async def worker(request):
        started.set()
        try:
            await asyncio.Event().wait()
        finally:
            cancelled.set()

    with client_for(local=worker) as client:
        path = submit(client)
        client.portal.call(asyncio.wait_for, started.wait(), 3)
        queue = client.app.state.compute_queue
    assert cancelled.is_set()
    job = queue.get_job(path.split("/")[-1], owner="owner:local")
    assert job.status == "failed" and job.finished_at is not None
    with pytest.raises(RuntimeError, match="closed"):
        queue.enqueue(OCRRequest(**IMAGE), owner="owner:local")
