import asyncio
from pathlib import Path
import subprocess
import tempfile
import threading
from types import SimpleNamespace

import httpx
import pytest
from fastapi.testclient import TestClient

from server.app import pptx_converter
from server.app.db import Database
from server.app.main import create_app
from sidecar import ocr_worker


CAPABILITIES = "/api/convert/capabilities"
CONVERT = "/api/convert/pptx"
UPSTREAM_URL = "https://converter.example.test/api/convert/pptx"
PPTX_TYPE = "application/vnd.openxmlformats-officedocument.presentationml.presentation"
PPT_TYPE = "application/vnd.ms-powerpoint"
PPTX_BYTES = b"PK\x03\x04\x00fixture\r\n--inkos-boundary-lookalike\r\nbinary\xff\r\n"
PPT_BYTES = b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1\x00fixture"
PDF_BYTES = b"%PDF-1.7\nfixture"
SECRET_HEADER = "X-InkOS-OCR-Secret"


@pytest.fixture(autouse=True)
def isolate_converter_environment(monkeypatch):
    for key in (
        "INKOS_PPTX_CONVERTER_URL",
        "INKOS_PPTX_CONVERTER_SECRET",
        "INKOS_PPTX_USE_OCR_HOST",
        "INKOS_PPTX_LOCAL_ENGINES",
        "INKOS_PPTX_MAX_BYTES",
        "INKOS_PPTX_TIMEOUT",
        "INKOS_OCR_SECRET",
        "INKOS_OCR_UPSTREAM_URL",
        "INKOS_UPSTREAM_OCR_URL",
        "INKOS_UPSTREAM_OCR_SECRET",
        "INKOS_OCR_PREWARM",
        "INKOS_ALLOWED_ORIGINS",
    ):
        monkeypatch.delenv(key, raising=False)
    monkeypatch.setattr(tempfile, "tempdir", str(Path(__file__).resolve().parents[1]))
    monkeypatch.setattr(pptx_converter, "_windows_registered", lambda _progid: False)
    monkeypatch.setattr(pptx_converter, "_libreoffice_path", lambda: None)


@pytest.fixture
def make_app():
    def build(*, require_auth=False, **options):
        return create_app(Database("sqlite:///:memory:"), require_auth=require_auth, **options)

    return build


@pytest.fixture
def make_client(make_app):
    def build(**options):
        return TestClient(make_app(**options))

    return build


@pytest.fixture
def select_engine(monkeypatch):
    def select(backend):
        executable = "soffice" if backend == "libreoffice" else "powershell.exe"
        engine = pptx_converter.LocalEngine(backend=backend, executable=executable)
        monkeypatch.setattr(pptx_converter, "detect_local_engine", lambda: engine)

    return select


@pytest.fixture
def upstream(monkeypatch):
    monkeypatch.setenv("INKOS_PPTX_CONVERTER_URL", UPSTREAM_URL)
    return httpx.MockTransport


@pytest.mark.parametrize("backend", ["powerpoint", "libreoffice", "wps", "none"])
def test_capabilities_report_local_backends(make_client, select_engine, backend):
    if backend != "none":
        select_engine(backend)
    with make_client() as client:
        response = client.get(CAPABILITIES)
    assert response.status_code == 200
    assert response.json() == {"pptx": backend != "none", "backend": backend}


@pytest.mark.parametrize("platform,override,installed,expected_probes,backend", [
    ("win32", None, {"powerpoint", "libreoffice", "wps"}, ["powerpoint"], "powerpoint"),
    ("win32", None, {"libreoffice", "wps"}, ["powerpoint", "libreoffice"], "libreoffice"),
    ("win32", None, {"wps"}, ["powerpoint", "libreoffice", "wps"], "wps"),
    ("win32", "wps,libreoffice,powerpoint", {"powerpoint", "libreoffice", "wps"}, ["wps"], "wps"),
    ("win32", "none", {"powerpoint", "libreoffice", "wps"}, [], "none"),
    ("linux", None, {"libreoffice"}, ["libreoffice"], "libreoffice"),
    ("linux", "powerpoint,wps,libreoffice", {"powerpoint", "wps"}, ["libreoffice"], "none"),
])
def test_capabilities_respect_engine_detection_order(
    make_client, monkeypatch, platform, override, installed, expected_probes, backend,
):
    monkeypatch.setattr(pptx_converter, "sys", SimpleNamespace(platform=platform))
    if override is not None:
        monkeypatch.setenv("INKOS_PPTX_LOCAL_ENGINES", override)
    probes = []

    def is_registered(progid):
        engine = {"PowerPoint.Application": "powerpoint", "KWPP.Application": "wps"}[progid]
        probes.append(engine)
        return engine in installed

    def find_libreoffice():
        probes.append("libreoffice")
        return "soffice" if "libreoffice" in installed else None

    monkeypatch.setattr(pptx_converter, "_windows_registered", is_registered)
    monkeypatch.setattr(pptx_converter, "_libreoffice_path", find_libreoffice)
    with make_client() as client:
        response = client.get(CAPABILITIES)
    assert response.status_code == 200
    assert response.json() == {"pptx": backend != "none", "backend": backend}
    assert probes == expected_probes


@pytest.mark.parametrize("settings", [
    {"INKOS_PPTX_CONVERTER_URL": "https://converter.example.test"},
    {"INKOS_PPTX_USE_OCR_HOST": "1", "INKOS_OCR_UPSTREAM_URL": UPSTREAM_URL},
    {"INKOS_PPTX_USE_OCR_HOST": "yes", "INKOS_UPSTREAM_OCR_URL": UPSTREAM_URL},
])
def test_capabilities_prefer_configured_upstream(make_client, monkeypatch, select_engine, settings):
    for key, value in settings.items():
        monkeypatch.setenv(key, value)
    select_engine("libreoffice")
    with make_client() as client:
        response = client.get(CAPABILITIES)
    assert response.status_code == 200
    assert response.json() == {"pptx": True, "backend": "upstream"}


def test_ocr_upstream_is_ignored_without_opt_in(make_client, monkeypatch):
    monkeypatch.setenv("INKOS_OCR_UPSTREAM_URL", UPSTREAM_URL)
    with make_client() as client:
        response = client.get(CAPABILITIES)
    assert response.json() == {"pptx": False, "backend": "none"}


@pytest.mark.parametrize("headers,params,payload,expected_type", [
    ({"Content-Type": PPTX_TYPE}, {"filename": "Quarterly.PPTX"}, PPTX_BYTES, PPTX_TYPE),
    ({"Content-Type": PPT_TYPE, "X-Filename": "Quarterly.PpT"}, {}, PPT_BYTES, PPT_TYPE),
    ({"Content-Type": "application/octet-stream", "Content-Disposition": 'attachment; filename="Quarterly.pptx"'},
     {}, PPTX_BYTES, PPTX_TYPE),
    ({"Content-Disposition": "attachment; filename*=UTF-8''Quarterly.ppt"}, {}, PPT_BYTES, PPT_TYPE),
    ({"Content-Type": "application/octet-stream"}, {}, PPTX_BYTES, PPTX_TYPE),
    ({}, {}, PPT_BYTES, PPT_TYPE),
])
def test_raw_upload_formats(make_client, upstream, headers, params, payload, expected_type):
    def convert(request):
        assert request.content == payload
        assert request.headers["Content-Type"] == expected_type
        expected_suffix = ".pptx" if expected_type == PPTX_TYPE else ".ppt"
        assert request.headers["X-Filename"].lower().endswith(expected_suffix)
        if params or "X-Filename" in headers or "Content-Disposition" in headers:
            assert request.headers["X-Filename"].lower().startswith("quarterly.")
        return httpx.Response(200, content=PDF_BYTES)

    with make_client(pptx_transport=upstream(convert)) as client:
        response = client.post(CONVERT, content=payload, params=params, headers=headers)
    assert response.status_code == 200
    assert response.content == PDF_BYTES
    assert response.headers["Content-Type"] == "application/pdf"
    assert response.headers["X-InkOS-Converter"] == "upstream"
    assert response.headers["Content-Disposition"].startswith('inline; filename="')


def multipart_body(disposition, payload=PPTX_BYTES):
    return (
        b"--inkos-boundary\r\nContent-Disposition: form-data; name=description\r\n\r\n"
        b"A presentation\r\n--inkos-boundary\r\nContent-Disposition: " + disposition +
        b"\r\nContent-Type: application/octet-stream\r\n\r\n" + payload + b"\r\n--inkos-boundary--\r\n"
    )


@pytest.mark.parametrize("boundary,disposition", [
    ("inkos-boundary", b'form-data; name="file"; filename="Meeting Deck.pptx"'),
    ('"inkos-boundary"', 'form-data; name="file"; filename="Meeting café.pptx"'.encode("utf-8")),
    ('"inkos-boundary"', b"form-data; name=file; filename=legacy.txt; filename*=UTF-8''Meeting%20caf%C3%A9.pptx"),
])
def test_multipart_upload_preserves_binary_and_accepts_utf8_filenames(make_client, upstream, boundary, disposition):
    def convert(request):
        assert request.content == PPTX_BYTES
        assert request.headers["Content-Type"] == PPTX_TYPE
        assert request.headers["X-Filename"].startswith("Meeting")
        return httpx.Response(200, content=PDF_BYTES)

    with make_client(pptx_transport=upstream(convert)) as client:
        response = client.post(
            CONVERT,
            content=multipart_body(disposition),
            headers={"Content-Type": f"multipart/form-data; boundary={boundary}"},
        )
    assert response.status_code == 200
    assert response.content == PDF_BYTES
    assert response.headers["Content-Disposition"].startswith('inline; filename="Meeting')


@pytest.mark.parametrize("disposition,params,expected_filename", [
    (b"form-data; name=file", {"filename": "query.pptx"}, "query.pptx"),
    (b"form-data; name=file", {}, "header.pptx"),
    (b'form-data; name=file; filename="part.pptx"', {"filename": "query.pptx"}, "part.pptx"),
])
def test_multipart_filename_fallback(make_client, upstream, disposition, params, expected_filename):
    def convert(request):
        assert request.content == PPTX_BYTES
        assert request.headers["X-Filename"] == expected_filename
        return httpx.Response(200, content=PDF_BYTES)

    with make_client(pptx_transport=upstream(convert)) as client:
        response = client.post(
            CONVERT,
            params=params,
            content=multipart_body(disposition),
            headers={"Content-Type": "multipart/form-data; boundary=inkos-boundary", "X-Filename": "header.pptx"},
        )
    assert response.status_code == 200
    assert response.content == PDF_BYTES


@pytest.mark.parametrize("params,content,headers", [
    ({"filename": "sample.docx"}, PPTX_BYTES, {}),
    ({"filename": "sample.pptx"}, PPT_BYTES, {}),
    ({"filename": "sample.ppt"}, PPTX_BYTES, {}),
    ({}, b"no recognized format", {}),
    ({}, b"", {}),
    ({}, multipart_body(b'form-data; name="file"; filename="empty.pptx"', b""),
     {"Content-Type": "multipart/form-data; boundary=inkos-boundary"}),
    ({}, multipart_body(b'form-data; name="attachment"; filename="presentation.pptx"'),
     {"Content-Type": "multipart/form-data; boundary=inkos-boundary"}),
])
def test_invalid_uploads_are_rejected_before_conversion(make_client, upstream, params, content, headers):
    def convert(_request):
        pytest.fail("The converter received an invalid upload")

    with make_client(pptx_transport=upstream(convert)) as client:
        response = client.post(CONVERT, params=params, content=content, headers=headers)
    assert response.status_code == 422


@pytest.mark.parametrize("with_content_length,expected_chunks", [(True, 0), (False, 2)])
def test_size_limit_rejects_oversized_body_early(make_app, monkeypatch, with_content_length, expected_chunks):
    monkeypatch.setenv("INKOS_PPTX_MAX_BYTES", "8")
    chunks_read = []

    async def body():
        for chunk in (b"PK\x03\x04", b"12345", b"tail"):
            chunks_read.append(chunk)
            yield chunk

    async def upload():
        app = make_app()
        async with app.router.lifespan_context(app):
            async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://testserver") as client:
                headers = {"Content-Length": "13"} if with_content_length else {}
                return await client.post(CONVERT, content=body(), headers=headers)

    assert asyncio.run(upload()).status_code == 413
    assert len(chunks_read) == expected_chunks


@pytest.mark.parametrize("method,path,options,valid_status", [
    ("GET", CAPABILITIES, {}, 200),
    ("POST", CONVERT, {"content": PPTX_BYTES}, 501),
])
def test_converter_endpoints_require_bearer_when_configured(make_client, method, path, options, valid_status):
    with make_client(require_auth=True, resolve_bearer=lambda token: "account" if token == "valid" else None) as client:
        for headers in ({}, {"Authorization": "Bearer invalid"}):
            response = client.request(method, path, headers=headers, **options)
            assert response.status_code == 401
            assert response.headers["WWW-Authenticate"] == "Bearer"
        response = client.request(method, path, headers={"Authorization": "Bearer valid"}, **options)
    assert response.status_code == valid_status


@pytest.mark.parametrize("method,path,options,valid_status", [
    ("GET", CAPABILITIES, {}, 200),
    ("POST", CONVERT, {"content": PPTX_BYTES}, 501),
])
def test_converter_endpoints_require_ocr_secret_when_configured(make_client, monkeypatch, method, path, options, valid_status):
    monkeypatch.setenv("INKOS_OCR_SECRET", "test-secret")
    with make_client() as client:
        for headers in ({}, {SECRET_HEADER: "incorrect"}):
            response = client.request(method, path, headers=headers, **options)
            assert response.status_code == 403
            assert response.json() == {"detail": "Invalid OCR secret"}
        response = client.request(method, path, headers={SECRET_HEADER: "test-secret"}, **options)
    assert response.status_code == valid_status


def test_converter_unavailable_response(make_client):
    with make_client() as client:
        response = client.post(CONVERT, content=PPTX_BYTES)
    assert response.status_code == 501
    assert response.json() == {
        "detail": "PPTX converter is not configured on this server. Install LibreOffice or configure "
                  "INKOS_PPTX_CONVERTER_URL, or export to PDF directly.",
        "code": "pptx_converter_unavailable",
    }


@pytest.mark.parametrize("result,expected_status", [("success", 200), ("error", 502), ("invalid pdf", 502)])
def test_libreoffice_command_and_temp_cleanup(make_client, monkeypatch, select_engine, result, expected_status):
    select_engine("libreoffice")
    directories = []

    def run(command, **options):
        input_path = Path(command[-1])
        directories.append(input_path.parent)
        assert input_path.name == "input.pptx"
        assert input_path.read_bytes() == PPTX_BYTES
        assert input_path.parent.name.startswith("inkos-pptx-")
        profile_argument = command[6]
        assert profile_argument.startswith(f"-env:UserInstallation={input_path.parent.as_uri()}/")
        assert command == [
            "soffice", "--headless", "--nologo", "--nofirststartwizard", "--nodefault", "--norestore",
            profile_argument, "--convert-to", "pdf", "--outdir", str(input_path.parent), str(input_path),
        ]
        assert options["timeout"] == 45.0
        if result == "error":
            raise subprocess.CalledProcessError(1, command)
        input_path.with_suffix(".pdf").write_bytes(PDF_BYTES if result == "success" else b"invalid")
        return subprocess.CompletedProcess(command, 0, b"", b"")

    monkeypatch.setattr(pptx_converter.subprocess, "run", run)
    with make_client() as client:
        response = client.post(CONVERT, params={"filename": r"..\..\Quarterly.pptx"}, content=PPTX_BYTES)
    assert response.status_code == expected_status
    if result == "success":
        assert response.content == PDF_BYTES
        assert response.headers["X-InkOS-Converter"] == "libreoffice"
        assert response.headers["Content-Disposition"] == 'inline; filename="Quarterly.pdf"'
    assert len(directories) == 1
    assert not directories[0].exists()


@pytest.mark.parametrize("backend,progid,timeout", [
    ("powerpoint", "PowerPoint.Application", False),
    ("powerpoint", "PowerPoint.Application", True),
    ("wps", "KWPP.Application", False),
])
def test_com_command_and_temp_cleanup(make_client, monkeypatch, select_engine, backend, progid, timeout):
    select_engine(backend)
    monkeypatch.setenv("INKOS_PPTX_TIMEOUT", "1")
    directories = []

    def run(command, **options):
        assert command[:8] == [
            "powershell.exe", "-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-STA", "-Command",
        ]
        script = command[8]
        assert progid in script
        assert "Get-Process" in script
        assert ".Presentations" in script
        assert ".Open(" in script
        assert ".SaveAs(" in script or ".ExportPdf(" in script
        assert ".Close(" in script
        assert "ReleaseComObject" in script
        assert ".Quit(" in script
        assert script.index("FinalReleaseComObject($app)") < script.index("[GC]::Collect()")
        assert "[GC]::WaitForPendingFinalizers()" in script
        input_path = Path(options["env"]["INKOS_PPTX_INPUT"])
        output_path = Path(options["env"]["INKOS_PPTX_OUTPUT"])
        assert str(input_path) not in script
        assert str(output_path) not in script
        assert input_path.name == "input.ppt"
        assert output_path == input_path.with_suffix(".pdf")
        assert input_path.read_bytes() == PPT_BYTES
        assert options["timeout"] == 5.0
        directories.append(input_path.parent)
        if timeout:
            raise subprocess.TimeoutExpired(command, options["timeout"])
        output_path.write_bytes(PDF_BYTES)
        return subprocess.CompletedProcess(command, 0, b"", b"")

    monkeypatch.setattr(pptx_converter.subprocess, "run", run)
    with make_client() as client:
        response = client.post(CONVERT, content=PPT_BYTES)
    assert response.status_code == (504 if timeout else 200)
    if not timeout:
        assert response.content == PDF_BYTES
        assert response.headers["X-InkOS-Converter"] == backend
    assert len(directories) == 1
    assert not directories[0].exists()


@pytest.mark.parametrize("locked_attempts,expected_cleanup_flags", [
    (2, [False, False, False]),
    (5, [False, False, False, False, True]),
])
def test_com_cleanup_keeps_valid_pdf_on_delayed_release(
    make_client, monkeypatch, select_engine, locked_attempts, expected_cleanup_flags,
):
    select_engine("powerpoint")
    work_dir = None
    attempts = []
    rmtree = pptx_converter.shutil.rmtree

    def run(command, **options):
        Path(options["env"]["INKOS_PPTX_OUTPUT"]).write_bytes(PDF_BYTES)
        return subprocess.CompletedProcess(command, 0)

    def remove(path, ignore_errors=False):
        nonlocal work_dir
        work_dir = path
        attempts.append(ignore_errors)
        if len(attempts) <= locked_attempts:
            if not ignore_errors:
                raise PermissionError("presentation files are still locked")
            return
        rmtree(path)

    monkeypatch.setattr(pptx_converter.subprocess, "run", run)
    monkeypatch.setattr(pptx_converter.shutil, "rmtree", remove)
    try:
        with make_client() as client:
            response = client.post(CONVERT, content=PPTX_BYTES)
        assert response.status_code == 200
        assert response.content == PDF_BYTES
        assert attempts == expected_cleanup_flags
    finally:
        if work_dir is not None:
            rmtree(work_dir, ignore_errors=True)


@pytest.mark.parametrize("configured_url", ["https://converter.example.test/", UPSTREAM_URL])
@pytest.mark.parametrize("secret_variable", ["INKOS_PPTX_CONVERTER_SECRET", "INKOS_OCR_SECRET", "INKOS_UPSTREAM_OCR_SECRET"])
def test_upstream_normalization_and_forwarding(make_client, monkeypatch, configured_url, secret_variable):
    monkeypatch.setenv("INKOS_PPTX_CONVERTER_URL", configured_url)
    monkeypatch.setenv(secret_variable, "upstream-secret")
    if secret_variable == "INKOS_PPTX_CONVERTER_SECRET":
        monkeypatch.setenv("INKOS_OCR_SECRET", "server-secret")
        monkeypatch.setenv("INKOS_UPSTREAM_OCR_SECRET", "fallback-secret")

    def convert(request):
        assert str(request.url) == UPSTREAM_URL
        assert request.method == "POST"
        assert request.content == PPTX_BYTES
        assert request.headers["Content-Type"] == PPTX_TYPE
        assert request.headers["X-Filename"] == "Quarterly.pptx"
        assert request.headers[SECRET_HEADER] == "upstream-secret"
        return httpx.Response(200, content=PDF_BYTES, headers={"X-InkOS-Converter": "powerpoint"})

    incoming_secret = "server-secret" if secret_variable == "INKOS_PPTX_CONVERTER_SECRET" else "upstream-secret"
    with make_client(pptx_transport=httpx.MockTransport(convert)) as client:
        response = client.post(CONVERT, content=PPTX_BYTES, headers={
            "X-Filename": "Quarterly.pptx", SECRET_HEADER: incoming_secret,
        })
    assert response.status_code == 200
    assert response.content == PDF_BYTES
    assert response.headers["X-InkOS-Converter"] == "powerpoint"
    assert response.headers["Content-Disposition"] == 'inline; filename="Quarterly.pdf"'


@pytest.mark.parametrize("upstream_result,expected_status", [
    (413, 413), (422, 422), (501, 501), (503, 502), ("invalid pdf", 502), ("connection", 502), ("timeout", 504),
])
def test_upstream_errors_with_no_local_converter(make_client, upstream, upstream_result, expected_status):
    def convert(request):
        if upstream_result == "timeout":
            raise httpx.ReadTimeout("test timeout", request=request)
        if upstream_result == "connection":
            raise httpx.ConnectError("test connection failure", request=request)
        if upstream_result == "invalid pdf":
            return httpx.Response(200, content=b"invalid")
        return httpx.Response(upstream_result, json={"detail": "upstream error"})

    with make_client(pptx_transport=upstream(convert)) as client:
        response = client.post(CONVERT, content=PPTX_BYTES)
    assert response.status_code == expected_status
    if expected_status in (413, 422):
        assert response.json() == {"detail": "upstream error"}
    elif expected_status == 501:
        assert response.json()["code"] == "pptx_converter_unavailable"
        assert "detail" in response.json()


@pytest.mark.parametrize("upstream_status", [501, 503])
def test_falls_back_to_libreoffice_when_upstream_fails(make_client, monkeypatch, select_engine, upstream, upstream_status):
    select_engine("libreoffice")

    def run(command, **_options):
        assert command[0] == "soffice"
        Path(command[-1]).with_suffix(".pdf").write_bytes(PDF_BYTES)
        return subprocess.CompletedProcess(command, 0, b"", b"")

    monkeypatch.setattr(pptx_converter.subprocess, "run", run)
    with make_client(pptx_transport=upstream(lambda _request: httpx.Response(upstream_status))) as client:
        response = client.post(CONVERT, content=PPTX_BYTES)
    assert response.status_code == 200
    assert response.content == PDF_BYTES
    assert response.headers["X-InkOS-Converter"] == "libreoffice"


def test_cors_allows_filename_header_and_exposes_conversion_headers(make_client, upstream):
    origin = "http://localhost:5173"
    with make_client(pptx_transport=upstream(lambda _request: httpx.Response(200, content=PDF_BYTES))) as client:
        preflight = client.options(CONVERT, headers={
            "Origin": origin,
            "Access-Control-Request-Method": "POST",
            "Access-Control-Request-Headers": "content-type,x-filename,x-inkos-ocr-secret",
        })
        response = client.post(CONVERT, content=PPTX_BYTES, headers={"Origin": origin, "X-Filename": "slides.pptx"})
    assert preflight.status_code == 200
    assert "x-filename" in preflight.headers["Access-Control-Allow-Headers"].lower()
    assert response.status_code == 200
    exposed_headers = {name.strip().lower() for name in response.headers["Access-Control-Expose-Headers"].split(",")}
    assert {"x-inkos-converter", "content-disposition"} <= exposed_headers


def test_ocr_status_and_inference_run_while_local_conversion_is_busy(make_app, monkeypatch, select_engine):
    select_engine("libreoffice")
    started = threading.Event()
    release = threading.Event()

    def run(command, **_options):
        started.set()
        assert release.wait(10), "The test did not release the conversion subprocess"
        Path(command[-1]).with_suffix(".pdf").write_bytes(PDF_BYTES)
        return subprocess.CompletedProcess(command, 0, b"", b"")

    monkeypatch.setattr(pptx_converter.subprocess, "run", run)
    monkeypatch.setattr(ocr_worker, "get_runtime_status", lambda: {"engines": {}})
    monkeypatch.setattr(ocr_worker, "recognize", lambda _request: {"text": "sample"})

    async def exercise_requests():
        app = make_app()
        async with app.router.lifespan_context(app):
            async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://testserver") as client:
                converting = asyncio.create_task(client.post(CONVERT, content=PPTX_BYTES))
                try:
                    assert await asyncio.to_thread(started.wait, 5), "Local conversion did not start"
                    status, inference = await asyncio.wait_for(asyncio.gather(
                        client.get("/api/ocr/status"),
                        client.post("/api/ocr", json={"clusterId": "fixture", "imageBase64": "AA=="}),
                    ), timeout=5)
                    assert not converting.done()
                    assert status.status_code == 200
                    assert status.json() == {"engines": {}}
                    assert inference.status_code == 200
                    assert inference.json()["text"] == "sample"
                finally:
                    release.set()
                    converted = await converting
                assert converted.status_code == 200
                assert converted.content == PDF_BYTES

    asyncio.run(exercise_requests())
