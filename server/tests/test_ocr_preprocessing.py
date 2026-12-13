import pytest

pytest.importorskip("numpy")
pytest.importorskip("PIL")

from PIL import Image, ImageChops, ImageDraw, ImageOps

from sidecar.ocr_worker import FORMULA_PADDING, _ink_crop, preprocess_for_formula, preprocess_for_text


@pytest.mark.parametrize("preprocess", [preprocess_for_formula, preprocess_for_text])
@pytest.mark.parametrize("size", [(1, 1), (16, 8)])
def test_preprocessing_keeps_tiny_blank_images_white(preprocess, size):
    image = Image.new("RGB", size, "white")

    prepared = preprocess(image)

    assert prepared.size == (32, 32)
    assert prepared.getextrema() == ((255, 255),) * 3


def test_formula_preprocessing_removes_ruled_paper_and_preserves_ink():
    paper = Image.new("RGB", (150, 110), (248, 243, 227))
    draw = ImageDraw.Draw(paper)
    for y in range(10, 110, 10):
        draw.line((0, y, 149, y), fill=(220, 215, 205))
    draw.line((45, 32, 45, 76), fill=(36, 34, 32), width=5)
    draw.line((65, 52, 105, 52), fill=(36, 34, 32), width=5)

    prepared = preprocess_for_formula(paper)
    dark_pixels = prepared.convert("L").point(lambda level: 255 if level < 128 else 0)
    left, top, right, bottom = dark_pixels.getbbox()

    assert (top, bottom) == (16, 144)
    assert 16 <= left <= 18
    assert 16 <= prepared.width - right <= 18
    assert dark_pixels.crop((left + 32, 0, right, prepared.height)).getbbox()[1] > 55


@pytest.mark.parametrize("stroke_width", [1, 10])
def test_formula_downscaling_only_thickens_sparse_thin_ink(stroke_width):
    image = Image.new("L", (320, 300), "white")
    ImageDraw.Draw(image).line((20, 20, 299, 279), fill=0, width=stroke_width)
    cropped = _ink_crop(image)
    assert cropped is not None
    resize_only = cropped.resize((round(cropped.width * 128 / cropped.height), 128), Image.Resampling.LANCZOS)
    baseline = ImageOps.expand(resize_only, border=FORMULA_PADDING, fill=255).convert("RGB")

    prepared = preprocess_for_formula(image)

    if stroke_width == 1:
        assert sum(baseline.convert("L").histogram()[:128]) == 0
        assert sum(prepared.convert("L").histogram()[:128]) > 128
    else:
        assert ImageChops.difference(prepared, baseline).getbbox() is None


@pytest.mark.parametrize("preprocess", [preprocess_for_formula, preprocess_for_text])
def test_preprocessing_composites_transparent_canvas_over_white(preprocess):
    transparent = Image.new("RGBA", (120, 90))
    draw = ImageDraw.Draw(transparent)
    draw.line((50, 30, 71, 61), fill="black", width=4)
    opaque = Image.alpha_composite(Image.new("RGBA", transparent.size, "white"), transparent)

    assert ImageChops.difference(preprocess(transparent), preprocess(opaque)).getbbox() is None


def test_pix2text_uses_minimal_side_margins_for_wide_formulas():
    from sidecar.ocr_worker import _predict_formula

    seen = []

    class DummyRecognizer:
        def recognize(self, image):
            seen.append(image.size)
            return {"text": r"\int_{0}^{1} x dx"}

    wide = Image.new("RGB", (600, 140), "white")
    ImageDraw.Draw(wide).line((10, 40, 590, 100), fill="black", width=4)
    prepared = preprocess_for_formula(wide)
    ink_w = prepared.width - FORMULA_PADDING * 2
    ink_h = prepared.height - FORMULA_PADDING * 2
    expected_margin = max(2, round(ink_h * 0.02))

    assert _predict_formula(prepared, "pix2text", DummyRecognizer()) == r"\int_{0}^{1} x dx"
    assert seen == [(ink_w + expected_margin * 2, ink_h + expected_margin * 2)]
