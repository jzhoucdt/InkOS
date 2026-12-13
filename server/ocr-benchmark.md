# InkOS local OCR benchmark

**Selected provider: CUDAExecutionProvider.** On the NVIDIA GeForce RTX 4070 (12 GB, driver 610.88), CUDA matched the expected LaTeX and evaluation on all three handwritten crops and was 1.9 to 3.2 times as fast as CPU. DirectML matched all three results and ran slower than CPU.

## Runtime setup

- Python 3.11.17, Intel Core i5-11600K, CPU Torch 2.8.0, Pix2Text 1.1.7 with MFR-1.5 ONNX, and Optimum 1.27.0. The comparison used ONNX Runtime 1.24.4 for all three providers. The CPU run selected CPU explicitly under the CUDA wheel.
- Install the base packages from `server/requirements.txt` and `server/requirements-ocr.txt` first. ONNX Runtime wheels share the `onnxruntime` import. Uninstall every installed variant before switching.
- For CUDA 12 and cuDNN 9 on Windows, install the CUDA wheel and NVIDIA runtime wheels shown below, or supply compatible DLLs from an existing installation. This workstation used existing CUDA 12 and cuDNN 9 DLLs staged under `server/.venv/Lib/site-packages/nvidia/*/bin`. ORT preloads them before creating CUDA sessions. A system CUDA Toolkit and CUDA-enabled Torch are optional.
- For DirectML, use the same uninstall command and install `onnxruntime-directml==1.24.4`. For CPU, install `onnxruntime>=1.18,<2`.
- Pre-provisioned models live in `sidecar/models/pix2text/mfr` and `sidecar/models/rapid-latex-ocr`. RapidOCR's text models ship with its wrapper. Use `INKOS_OCR_MODEL_DIR` to override the model root and `INKOS_OCR_OFFLINE=1` to restrict formula OCR to local models and caches.

```powershell
$python = ".\server\.venv\Scripts\python.exe"
& $python -m pip uninstall -y onnxruntime onnxruntime-directml onnxruntime-gpu
& $python -m pip install "onnxruntime-gpu[cuda,cudnn]==1.24.4" nvidia-cublas-cu12
```

Set `INKOS_OCR_DEVICE` before starting the process. `auto` (the default) and `gpu` try CUDA, DirectML, then CPU based on installed providers and successful initialization. `cuda` and `dml` each try their named provider and then CPU. `cpu` uses CPU directly. If GPU inference raises an error, the worker rebuilds that engine on CPU, retries the request, and keeps using CPU for that engine. `INKOS_OCR_PREWARM=1` loads Pix2Text during FastAPI startup. The default is lazy loading.

`GET /api/ocr/status` uses the same authentication as `POST /api/ocr`. After CUDA verification, the actual loaded provider lists were:

```json
{
  "pix2text": ["CUDAExecutionProvider", "CPUExecutionProvider"],
  "rapidocr": ["CUDAExecutionProvider", "CPUExecutionProvider"],
  "rapid-latex-ocr": ["CUDAExecutionProvider", "CPUExecutionProvider"]
}
```

Pix2Text's encoder and decoder each reported this list. DirectML reported `["DmlExecutionProvider", "CPUExecutionProvider"]` for the same three engines and ran on DXGI adapter 0, the RTX 4070. CPU mode reported only `CPUExecutionProvider` for all three.

## Handwritten formula results

The source image is 731 x 1016 px. Pillow crops stayed in memory. The crop boxes were top `(0, 65, 731, 325)`, middle `(0, 375, 731, 635)`, and bottom `(0, 680, 731, 985)`.

Each latency is the median of three warm TestClient `POST /api/ocr` requests after one untimed request per crop. Timings include PNG decoding, preprocessing, formula recognition and its retries, LaTeX evaluation, and HTTP handling. Each provider ran in a fresh process. Cold load includes model imports and session creation for Pix2Text. VRAM is the whole-GPU delta from the process's pre-load reading using `nvidia-smi`, so desktop activity can affect the figure. Idle CPU is process CPU time divided by elapsed time over a three-second interval.

| Crop | Exact LaTeX | Exact / numeric result | CPU ms | DirectML ms | CUDA ms |
| --- | --- | --- | ---: | ---: | ---: |
| Top | `1+1=2` | `2` / `2` | 488.1 | 777.8 | 151.4 |
| Middle | `\int_{1}^{5} x^{2} dx=` | `124/3` / `41.333333` | 410.1 | 1490.2 | 207.7 |
| Bottom | `\int_{1}^{5} x^{2} dx=` | `124/3` / `41.333333` | 414.3 | 1547.4 | 223.1 |

| Provider | Pix2Text cold load (s) | VRAM after load (MiB) | VRAM after top / middle / bottom (MiB) | Idle CPU after formula / after all engines |
| --- | ---: | ---: | ---: | ---: |
| CPU | 18.41 | 0 | 0 / 0 / 0 | 0.0% / 0.0% |
| DirectML | 25.59 | +130 | +218 / +227 / +220 | 0.0% / 0.0% |
| CUDA | 20.32 | +370 | +405 / +405 / +405 | 0.0% / 0.0% |

RapidOCR returned `Meeting notes` on all three backends. RapidLaTeXOCR also ran on all three. It misread the top crop on each backend, consistent with the earlier CPU benchmark. Pix2Text remains the primary formula engine.

## Verification

- `python -B -m pytest server/tests` passed all 72 tests in 4.37 s, including exact sync and OCR response assertions, provider fallback, status authentication, and opt-in prewarm.
- `python -B sidecar/ocr_worker.py --self-test` passed.
- `python -B -m pip check` reported three distribution-name mismatches. PyMuPDF 2.2, RapidOCR ONNX Runtime 1.4.4, and RapidLaTeXOCR 0.0.9 declare a dependency on the CPU package name `onnxruntime`. The CUDA wheel provides the shared import and the tested OCR paths worked. Reinstalling the CPU wheel alongside it would overwrite shared files.
- Benchmarks ran in-process with TestClient. No InkOS Uvicorn server was started.

## Files changed

- `sidecar/ocr_worker.py`
- `server/app/main.py`
- `server/requirements-ocr.txt`
- `server/ocr-benchmark.md`
- `server/tests/test_ocr_runtime.py`
- `server/tests/test_ocr_status_api.py`
