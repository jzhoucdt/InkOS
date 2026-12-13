from base64 import b64decode, b64encode
from io import BytesIO
from math import pi
from xml.etree import ElementTree

import pytest
from PIL import Image, ImageColor, ImageDraw

from mcp import ink_render
from mcp.ink_render import open_pdf_page, overview_extent, render


def _image(result):
    with Image.open(BytesIO(b64decode(result["png_base64"]))) as image:
        return image.convert("RGB")


def _stroke(points, color, kind="gel", size=6, smoothing=0):
    xs, ys = zip(*points)
    return {
        "bbox": {"minX": min(xs) - size, "minY": min(ys) - size,
                 "maxX": max(xs) + size, "maxY": max(ys) + size},
        "brush": {"kind": kind, "color": color, "size": size, "smoothing": smoothing, "opacity": 1},
        "points": [{"x": x, "y": y, "pressure": .5} for x, y in points],
    }


@pytest.mark.parametrize("use_disk", [False, True])
def test_pdf_content_crop_highlighter_and_svg(use_disk, tmp_path):
    with Image.new("RGB", (150, 100), "white") as first, first.copy() as second, BytesIO() as output:
        ImageDraw.Draw(second).rectangle((20, 20, 100, 80), fill="black")
        first.save(output, "PDF", save_all=True, append_images=[second])
        source = output.getvalue()
    if use_disk:
        path = tmp_path / "source.pdf"
        path.write_bytes(source)
        source = path

    highlighter = _stroke([(5, 30), (130, 30)], "#FFFF00", kind="highlighter", size=8)
    red_ink = _stroke([(35, 50), (75, 50)], "#F00040")
    with open_pdf_page(source, 2) as page:
        assert page is not None
        assert page.get_size() == (150, 100)
        box, scale = overview_extent([], page_size=page.get_size())
        png = _image(render([highlighter, red_ink], box, scale, pdf_page=page))
        assert png.size == (150, 100)
        assert png.getpixel((50, 30)) == (0, 0, 0)
        assert png.getpixel((120, 30))[:2] == (255, 255)
        assert png.getpixel((120, 30))[2] < 10
        assert png.getpixel((50, 50)) == (240, 0, 64)

        cropped = _image(render([], (15, 15, 25, 25), 3, pdf_page=page))
        assert cropped.size == (30, 30)
        assert cropped.getpixel((3, 3))[0] > 230
        assert cropped.getpixel((25, 25))[0] < 20

        svg = render([highlighter, red_ink], box, scale, pdf_page=page, svg=True)["svg"]
        composite = ElementTree.fromstring(svg).find("{http://www.w3.org/2000/svg}image")
        assert composite is not None
        uri = composite.attrib["{http://www.w3.org/1999/xlink}href"]
        assert uri.startswith("data:image/png;base64,")
        assert _image({"png_base64": uri.partition(",")[2]}).tobytes() == png.tobytes()

    with open_pdf_page(source, 1) as page:
        assert _image(render([], (0, 0, 150, 100), 1, pdf_page=page)).getpixel((50, 30)) == (255, 255, 255)
    with open_pdf_page(source, 3) as page:
        assert page is None


def test_pdf_overview_preserves_ink_in_page_margins():
    with Image.new("RGB", (150, 100), "white") as source, BytesIO() as output:
        ImageDraw.Draw(source).rectangle((20, 20, 100, 80), fill="black")
        source.save(output, "PDF")
        pdf = output.getvalue()

    strokes = [_stroke([(-18, 50), (-8, 50)], "#F00040"), _stroke([(140, 50), (171, 50)], "#008000")]
    with open_pdf_page(pdf, 1) as page:
        page_size = page.get_size()
        box, scale = overview_extent(strokes, page_size=page_size, include_page_margins=True)
        assert box == (-24, 0, 177, 100)
        image = _image(render(strokes, box, scale, pdf_page=page, page_size=page_size))
        assert image.size == (201, 100)
        assert image.getpixel((12, 50)) == (240, 0, 64)
        assert image.getpixel((189, 50)) == (0, 128, 0)
        assert image.getpixel((74, 30)) == (0, 0, 0)
        assert image.getpixel((29, 30)) == (255, 255, 255)


def test_missing_renderer_and_invalid_pdf_fall_back(monkeypatch):
    with open_pdf_page(b"not PDF data", 1) as page:
        assert page is None
    monkeypatch.setattr(ink_render, "pdfium", None)
    with open_pdf_page(b"unused", 1) as page:
        assert page is None
        image = _image(render([_stroke([(10, 10), (30, 10)], "#230045")], (0, 0, 50, 25), 1, pdf_page=page))
    assert image.getpixel((20, 10)) == (35, 0, 69)


@pytest.mark.parametrize(("tone", "hex_color"), [
    ("kokuyo", "#F8F7F0"), ("cream", "#F6EFE0"), ("white", "#FFFFFF"), ("mist", "#F1F2F4"),
    ("sage", "#EEF4EC"), ("ice", "#EEF4F9"), ("blush", "#FAF2F3"), ("kraft", "#EADCC4"),
    ("dark", "#181A1E"), ("chalkboard", "#1D2B24"), ("blueprint", "#16325B"),
    ("sepia", "#F8F3E6"), ("soft-gray", "#F1F2F4"),
])
def test_paper_palette_matches_frontend(tone, hex_color):
    image = _image(render([], (0, 0, 20, 20), 1, paper={"pattern": "blank", "tone": tone}))
    assert image.getpixel((10, 10)) == ImageColor.getrgb(hex_color)


def test_custom_grid_keeps_canvas_phase_in_crop():
    paper = {"pattern": "grid", "tone": "blueprint", "spacing": 20, "opacity": 1,
             "customBgColor": "123", "customLineColor": "#ADB9C9"}
    image = _image(render([], (5, 6, 45, 46), 1, paper=paper))
    assert image.getpixel((10, 10)) == (17, 34, 51)
    assert image.getpixel((15, 10))[0] > 100
    assert image.getpixel((10, 14))[0] > 100


def test_chalkboard_composites_media_note_spatial_badge_and_white_chalk():
    with Image.new("RGB", (12, 12), "#FF8000") as square, BytesIO() as output:
        square.save(output, "PNG")
        encoded = "data:image/png;base64," + b64encode(output.getvalue()).decode("ascii")
    clip = {"x": 20, "y": 20, "width": 36, "height": 30, "imageDataUrl": encoded, "sourcePage": 5}
    photo = {"x": 62, "y": 26, "width": 28, "height": 12, "imageDataUrl": encoded, "rotation": pi / 2}
    note = {"x": 110, "y": 10, "width": 100, "height": 65, "content": "# Notes\nwrap on this line"}
    badge = {"bbox": {"minX": 120, "minY": 80, "maxX": 150, "maxY": 90}, "label": "Chapter P.5",
             "badgeOffset": {"dx": 8, "dy": 4}}
    chalk = _stroke([(12, 82), (100, 82)], "#FFFFFF")
    scene = dict(clips=[clip], images=[photo], notes=[note], spatial_badges=[badge],
                 paper={"pattern": "blank", "tone": "chalkboard"})
    image = _image(render([chalk], (0, 0, 230, 125), 1, **scene))
    assert image.getpixel((5, 5)) == (29, 43, 36)
    assert image.getpixel((50, 82)) == (255, 255, 255)
    assert image.getpixel((40, 44)) == (255, 128, 0)
    assert image.getpixel((46, 30)) != (255, 128, 0)
    assert image.getpixel((76, 21)) == (255, 128, 0)
    assert image.getpixel((65, 32)) == (29, 43, 36)
    note_pixels = image.crop((117, 17, 205, 67))
    assert any(min(rgb) > 180 for _, rgb in note_pixels.getcolors(note_pixels.width * note_pixels.height))
    assert image.getpixel((150, 105)) != (29, 43, 36)


def test_high_smoothing_snaps_to_endpoints():
    points = [(10, 45), (45, 10), (80, 45)]
    smooth = _image(render([_stroke(points, "#111111", smoothing=.99)], (0, 0, 100, 60), 1))
    unsmoothed = _image(render([_stroke(points, "#111111")], (0, 0, 100, 60), 1))
    assert smooth.getpixel((45, 45))[0] < 30
    assert smooth.getpixel((45, 10)) == (255, 255, 255)
    assert unsmoothed.getpixel((45, 10))[0] < 30


def test_dark_neon_has_a_bright_core_and_colored_halo():
    stroke = _stroke([(15, 45), (105, 45)], "#FF0080", kind="neon", size=8)
    image = _image(render([stroke], (0, 0, 120, 130), 1, paper={"tone": "dark"}))
    assert min(image.getpixel((60, 45))) > 235
    halo = image.getpixel((60, 55))
    assert halo[0] > 35 and halo[0] > halo[1]
    assert image.getpixel((60, 120)) == (24, 26, 30)


def test_shape_fill_stroke_and_masking_tape():
    points = [(30, 15), (90, 65)]
    shape = {**_stroke(points, "#225588"), "shape": {
        "kind": "rounded-rect", "x1": 30, "y1": 15, "x2": 90, "y2": 65,
        "strokeWidth": 5, "strokeColor": "#225588", "fillColor": "#FFEEC0", "opacity": 1,
        "fillMode": "both", "cornerRadius": 6,
    }}
    under = _stroke([(10, 45), (110, 45)], "#101010")
    box = (0, 0, 120, 80)
    image = _image(render([under, shape], box, 1))
    assert image.getpixel((55, 15)) == pytest.approx((34, 85, 136), abs=3)
    assert image.getpixel((55, 45)) == (255, 238, 192)

    shape["shape"].update(maskReveal=True, revealed=False, opacity=.2)
    closed = _image(render([under, shape], box, 1))
    interior = closed.crop((42, 28, 78, 58))
    assert min(closed.getpixel((55, 45))) > 120
    assert len(interior.getcolors()) > 2

    shape["shape"]["revealed"] = True
    revealed = _image(render([under, shape], box, 1))
    assert max(revealed.getpixel((55, 45))) < 75
    assert min(revealed.getpixel((55, 32))) > 230
