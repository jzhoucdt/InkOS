import sys
from types import SimpleNamespace

import pytest

from sidecar import ocr_worker as worker


CPU = worker.CPU_PROVIDER
CUDA = worker.CUDA_PROVIDER
DML = worker.DML_PROVIDER


@pytest.fixture
def runtime(monkeypatch):
    monkeypatch.setattr(worker, "_engines", {})
    monkeypatch.delenv("INKOS_OCR_DEVICE", raising=False)
    runtime = SimpleNamespace(get_available_providers=lambda: [DML, "AzureExecutionProvider", CUDA, CPU])
    monkeypatch.setitem(sys.modules, "onnxruntime", runtime)
    return runtime


@pytest.mark.parametrize(("device", "expected"), [
    ("auto", (CUDA, DML, CPU)),
    ("gpu", (CUDA, DML, CPU)),
    ("cuda", (CUDA, CPU)),
    ("dml", (DML, CPU)),
    ("cpu", (CPU,)),
    ("unknown", (CUDA, DML, CPU)),
])
def test_provider_candidates(runtime, device, expected):
    assert worker._provider_candidates(device, runtime.get_available_providers()) == expected


def test_explicit_mode_falls_back_when_requested_provider_is_missing():
    assert worker._provider_candidates("cuda", [DML, CPU]) == (CPU,)
    assert worker._provider_candidates("dml", [CUDA, CPU]) == (CPU,)


def test_missing_onnx_runtime_has_empty_status(runtime, monkeypatch):
    monkeypatch.setitem(sys.modules, "onnxruntime", None)
    assert worker.get_runtime_status() == {
        "requestedDevice": "auto",
        "availableProviders": [],
        "activeProviders": {},
        "primaryFormulaEngine": "pix2text",
    }


def test_auto_tries_dml_after_cuda_initialization_error(runtime, monkeypatch, caplog):
    calls = []
    recognizer = object()

    def initialize(engine, provider):
        calls.append((engine, provider))
        if provider == CUDA:
            raise RuntimeError("Missing CUDA DLL")
        return worker._LoadedEngine(recognizer, (provider, CPU))

    monkeypatch.setattr(worker, "_initialize_engine", initialize)
    assert worker.load_engine("pix2text") is recognizer
    assert worker.load_engine("pix2text") is recognizer
    assert calls == [("pix2text", CUDA), ("pix2text", DML)]
    assert "Missing CUDA DLL" in caplog.text
    assert worker.get_runtime_status() == {
        "requestedDevice": "auto",
        "availableProviders": runtime.get_available_providers(),
        "activeProviders": {"pix2text": [DML, CPU]},
        "primaryFormulaEngine": "pix2text",
    }


def test_silent_cpu_session_fallback_reloads_entire_engine(runtime, monkeypatch, caplog):
    calls = []

    def load_pix2text(provider):
        calls.append(provider)
        encoder = SimpleNamespace(get_providers=lambda: [provider], disable_fallback=lambda: None)
        decoder = SimpleNamespace(get_providers=lambda: [CPU], disable_fallback=lambda: None)
        return SimpleNamespace(model=SimpleNamespace(parts=[
            SimpleNamespace(session=encoder), SimpleNamespace(session=decoder),
        ]))

    monkeypatch.setenv("INKOS_OCR_DEVICE", "dml")
    monkeypatch.setattr(worker, "_load_pix2text", load_pix2text)
    worker.load_engine("pix2text")
    assert calls == [DML, CPU]
    assert "did not initialize" in caplog.text
    assert worker.get_runtime_status()["activeProviders"] == {"pix2text": [CPU]}


@pytest.mark.parametrize("engine", ["pix2text", "rapidocr", "rapid-latex-ocr"])
def test_failed_gpu_inference_retries_and_keeps_cpu(runtime, engine, monkeypatch, caplog):
    loads = []
    inferences = []

    def initialize(name, provider):
        loads.append((name, provider))
        return worker._LoadedEngine(provider, (provider, CPU) if provider != CPU else (CPU,))

    def infer(provider):
        inferences.append(provider)
        if provider == CUDA:
            raise RuntimeError("GPU runtime failed")
        return "1+1=2"

    monkeypatch.setattr(worker, "_initialize_engine", initialize)
    assert worker._run_engine(engine, infer) == "1+1=2"
    assert worker._run_engine(engine, infer) == "1+1=2"
    assert loads == [(engine, CUDA), (engine, CPU)]
    assert inferences == [CUDA, CPU, CPU]
    assert "Retrying on CPU" in caplog.text
    assert worker.get_runtime_status()["activeProviders"] == {engine: [CPU]}


@pytest.mark.parametrize("provider", [CPU, CUDA, DML])
def test_session_options_disable_spinning_and_configure_directml(runtime, provider):
    class SessionOptions:
        enable_mem_pattern = True
        execution_mode = None

        def __init__(self):
            self.entries = {}

        def add_session_config_entry(self, key, value):
            self.entries[key] = value

    runtime.SessionOptions = SessionOptions
    runtime.ExecutionMode = SimpleNamespace(ORT_SEQUENTIAL=object())
    options = worker._session_options(provider)
    assert options.entries == {"session.intra_op.allow_spinning": "0", "session.inter_op.allow_spinning": "0"}
    assert options.enable_mem_pattern is (provider != DML)
    assert options.execution_mode is (runtime.ExecutionMode.ORT_SEQUENTIAL if provider == DML else None)
