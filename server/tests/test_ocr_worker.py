import base64
import io

import pytest

pytest.importorskip("PIL")
pytest.importorskip("numpy")

from PIL import Image, ImageDraw

from sidecar import ocr_worker


@pytest.fixture
def request_body():
    image = Image.new("RGBA", (30, 30))
    ImageDraw.Draw(image).line((4, 6, 20, 22), fill="black", width=3)
    output = io.BytesIO()
    image.save(output, format="PNG")
    return {"clusterId": "ink", "imageBase64": base64.b64encode(output.getvalue()).decode()}


def test_png_accepts_a_data_url_and_preserves_alpha(request_body):
    encoded = request_body["imageBase64"]
    image = ocr_worker.decode_png(ocr_worker.PNG_DATA_URL + encoded)
    assert image.getpixel((0, 0))[3] == 0
    assert image.size == (30, 30)


@pytest.mark.parametrize("data", ["%%%", base64.b64encode(b"not a PNG").decode()])
def test_png_rejects_invalid_payloads(data):
    with pytest.raises(ValueError):
        ocr_worker.decode_png(data)


def test_png_rejects_oversized_dimensions(request_body):
    data = bytearray(base64.b64decode(request_body["imageBase64"]))
    data[16:20] = (ocr_worker.MAX_IMAGE_EDGE + 1).to_bytes(4, "big")
    with pytest.raises(ValueError, match="pixel dimensions"):
        ocr_worker.decode_png(base64.b64encode(data).decode())


def test_explicit_formula_engine_falls_back(request_body, monkeypatch):
    engines = []

    def infer(_image, engine):
        engines.append(engine)
        if engine == "rapid-latex-ocr":
            raise FileNotFoundError("missing model")
        return "1+1=2"

    monkeypatch.setattr(ocr_worker, "_infer_formula", infer)
    monkeypatch.setattr(ocr_worker, "evaluate_latex_detailed", lambda _latex: {
        "exact": "2", "numeric": "2", "evalStatus": "ok", "evalError": None,
    })
    result = ocr_worker.recognize({**request_body, "engine": "rapid-latex-ocr", "evaluate": True})
    assert engines == ["rapid-latex-ocr", "pix2text"]
    assert result == {"clusterId": "ink", "text": "1+1=2", "latex": "1+1=2", "evalStatus": "ok",
                      "evalError": None, "evaluated": {"exact": "2", "numeric": "2"}}


@pytest.mark.parametrize("status", ["timeout", "unsolvable", "syntax_error"])
def test_evaluation_failure_preserves_recognized_formula(request_body, monkeypatch, status):
    latex = r"\int_0^1 \frac{1}{x} dx"
    error = "暂无法求得该算式的值"

    def evaluate(source):
        assert source == latex
        return {"exact": None, "numeric": None, "evalStatus": status, "evalError": error}

    monkeypatch.setattr(ocr_worker, "_recognize_formula", lambda *_: latex)
    monkeypatch.setattr(ocr_worker, "evaluate_latex_detailed", evaluate)
    result = ocr_worker.recognize({**request_body, "mode": "formula", "evaluate": True})
    assert result == {"clusterId": "ink", "text": latex, "latex": latex, "evalStatus": status, "evalError": error}


def test_evaluation_requested_without_recognized_formula(request_body, monkeypatch):
    monkeypatch.setattr(ocr_worker, "_recognize_text", lambda _image: "Meeting notes")
    result = ocr_worker.recognize({**request_body, "mode": "text", "evaluate": True})
    assert result["text"] == "Meeting notes"
    assert "evaluated" not in result
    assert result["evalStatus"] == "syntax_error"
    assert result["evalError"]


def test_auto_keeps_plain_words(request_body, monkeypatch):
    monkeypatch.setattr(ocr_worker, "_recognize_text", lambda _image: "Meeting notes")
    monkeypatch.setattr(ocr_worker, "_recognize_formula", lambda *_: pytest.fail("unexpected formula OCR"))
    assert ocr_worker.recognize({**request_body, "engine": "auto"}) == {
        "clusterId": "ink", "text": "Meeting notes",
    }


@pytest.mark.parametrize("evaluation_options", [{}, {"evaluate": False}], ids=["omitted", "disabled"])
def test_auto_selects_recognized_math(request_body, monkeypatch, evaluation_options):
    monkeypatch.setattr(ocr_worker, "_recognize_text", lambda _image: "S\nxV\nV1")
    latex = r"\int_{1}^{5} x^{2} dx="
    monkeypatch.setattr(ocr_worker, "_recognize_formula", lambda *_: latex)
    result = ocr_worker.recognize({**request_body, "mode": "auto", **evaluation_options})
    assert result == {"clusterId": "ink", "text": latex, "latex": latex}


def test_clean_latex_strips_wrappers_and_joins_differential():
    latex = r"$$\displaystyle \int_{1}^{5} x^{2} d x=$$"
    assert ocr_worker.clean_latex(latex) == r"\int_{1}^{5} x^{2} dx="


def test_text_joins_boxes_on_the_same_line(request_body, monkeypatch):
    def box(x, y):
        return [[x, y], [x + 10, y], [x + 10, y + 8], [x, y + 8]]

    items = [(box(0, 0), "Meeting", 0.9), (box(15, 2), "notes", 0.9), (box(0, 15), "Today", 0.9)]
    monkeypatch.setattr(ocr_worker, "load_engine", lambda _engine: lambda _image: (items, None))
    result = ocr_worker.recognize({**request_body, "mode": "text"})
    assert result == {"clusterId": "ink", "text": "Meeting notes\nToday"}
