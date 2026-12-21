"""Composite InkOS targets in their original canvas coordinates."""

from base64 import b64decode, b64encode
from binascii import Error as Base64Error
from collections.abc import Callable, Iterable, Sequence
from contextlib import contextmanager
from functools import lru_cache
from io import BytesIO
from math import atan2, ceil, cos, floor, hypot, isfinite, log2, pi, sin, sqrt, tan
from pathlib import Path
from re import fullmatch, sub
from threading import RLock
from typing import Any
from xml.etree.ElementTree import Element, SubElement, tostring

from PIL import Image, ImageChops, ImageColor, ImageDraw, ImageFilter, ImageFont, ImageOps

from .ink_store import as_bbox, BOX_KEYS, union_boxes

try:
    import pypdfium2 as pdfium
except (ImportError, OSError):
    pdfium = None


MARK_COLOR = "#d7172f"
MUTED_MARK_COLOR = "#94a3b8"
MUTED_INK_COLOR = (184, 190, 200)
PAPER_TONES = {
    "kokuyo": ("#F8F7F0", "#CFDCE2"), "cream": ("#F6EFE0", "#DFD3BD"),
    "white": ("#FFFFFF", "#E2E5EC"), "mist": ("#F1F2F4", "#D8DCE3"),
    "sage": ("#EEF4EC", "#CFE0CC"), "ice": ("#EEF4F9", "#CFDDE9"),
    "blush": ("#FAF2F3", "#E8D4D8"), "kraft": ("#EADCC4", "#CEBA98"),
    "dark": ("#181A1E", "#2D313B"), "chalkboard": ("#1D2B24", "#30453B"),
    "blueprint": ("#16325B", "#3A649E"), "sepia": ("#F8F3E6", "#DFD3BD"),
    "soft-gray": ("#F1F2F4", "#D8DCE3"),
}
LAYER_ORDER = ("base", "tool:images", "tool:highlighter", "tool:pencil", "tool:gel", "tool:fountain",
               "tool:engineering", "tool:neon", "tool:shape", "tool:text", "ai-notes")
_PDF_LOCK = RLock()  # PDFium handles are not thread-safe, even across documents.
Point = tuple[float, float]
Bounds = tuple[float, float, float, float]
Record = dict[str, Any]
BlobSource = Path | bytes


@contextmanager
def open_pdf_page(source: BlobSource | None, page_number: int):
    """Open an original page for one render, retaining disk-backed PDF access."""
    if pdfium is None or source is None or page_number is None or page_number < 1:
        yield None
        return
    doc = page = None
    try:
        with _PDF_LOCK:
            try:
                doc = pdfium.PdfDocument(str(source) if isinstance(source, Path) else source)
                if page_number <= len(doc):
                    page = doc[page_number - 1]
            except (pdfium.PdfiumError, OSError, ValueError):
                pass
        yield page
    finally:
        with _PDF_LOCK:
            try:
                if page is not None:
                    page.close()
            finally:
                if doc is not None:
                    doc.close()


def pdf_page_size(page):
    with _PDF_LOCK:
        return page.get_size()


def pdf_text(page, bbox=None):
    with _PDF_LOCK:
        text_page = page.get_textpage()
        try:
            if bbox is None:
                return text_page.get_text_bounded()
            # PDFium measures up from the bottom of the page.
            height = page.get_height()
            return text_page.get_text_bounded(bbox["minX"], height - bbox["maxY"],
                                              bbox["maxX"], height - bbox["minY"])
        finally:
            text_page.close()


def _pdf_underlay(image, page, page_size, box, pixel_scale, opacity):
    if page is None or not opacity:
        return
    x0, y0, x1, y1 = box
    pdf_width, pdf_height = pdf_page_size(page)
    width, height = page_size or (pdf_width, pdf_height)
    left, top = max(0, x0), max(0, y0)
    right, bottom = min(width, x1), min(height, y1)
    if right <= left or bottom <= top:
        return

    # The bitmap contains only the requested intersection, even for a small crop on a large PDF.
    pdf_x, pdf_y = pdf_width / width, pdf_height / height
    crop = (left * pdf_x, (height - bottom) * pdf_y, (width - right) * pdf_x, top * pdf_y)
    position = (round((left - x0) * pixel_scale), round((top - y0) * pixel_scale))
    size = (max(1, round((right - x0) * pixel_scale) - position[0]),
            max(1, round((bottom - y0) * pixel_scale) - position[1]))
    try:
        with _PDF_LOCK:
            bitmap = page.render(scale=pixel_scale / pdf_x, crop=crop, draw_annots=True, limit_image_cache=True)
            try:
                # Pillow can share the bitmap buffer. Detach before destroying it.
                raster = bitmap.to_pil().copy()
            finally:
                bitmap.close()
        if raster.size != size:
            raster = raster.resize(size, Image.Resampling.LANCZOS)
        mask = Image.new("L", size, round(opacity * 255)) if opacity < 1 else None
        image.paste(raster, position, mask)
    except (pdfium.PdfiumError, OSError, ValueError):
        return


def _opacity(value, default=1):
    return min(1, max(0, value)) if isinstance(value, (int, float)) and isfinite(value) else default


def _rgb(value, fallback="#172238"):
    try:
        return ImageColor.getrgb(value)[:3]
    except (AttributeError, TypeError, ValueError):
        return ImageColor.getrgb(fallback)[:3]


def _paper_color(paper, key, fallback):
    value = paper.get(key, "")
    if isinstance(value, str) and fullmatch(r"#?(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})", value.strip()):
        return "#" + value.strip().lstrip("#")
    return fallback


def _dark(color):
    def linear(value):
        scl = value / 255
        return scl / 12.92 if scl <= .04045 else ((scl + .055) / 1.055) ** 2.4

    return sum(weight * linear(value) for weight, value in zip((.2126, .7152, .0722), _rgb(color))) < .25


def _draw_paper(image, paper, box, pixel_scale, supersample, background, dark):
    pattern = paper.get("pattern", "blank")
    spacing = paper.get("spacing", 28)
    if pattern == "blank" or not isinstance(spacing, (int, float)) or not isfinite(spacing) or spacing <= 0:
        return
    width, height = image.size
    raw = spacing * pixel_scale
    if raw <= 0:
        return
    density = 2 ** max(0, ceil(log2(9 * supersample) - log2(raw)))
    step = raw * density
    x, y = -box[0] * pixel_scale, -box[1] * pixel_scale
    _, default_line = PAPER_TONES.get(paper.get("tone"), PAPER_TONES["kokuyo"])
    rgb = _rgb(_paper_color(paper, "customLineColor", default_line))
    opacity = max(.08, _opacity(paper.get("opacity"), .85))
    base = _rgb(background)
    draw = ImageDraw.Draw(image)

    def positions(origin, extent):
        return [(round(origin + i * step), i * density)
                for i in range(floor(-origin / step), ceil((extent - origin) / step) + 1)]

    def color(factor=1, line_rgb=rgb):
        alpha = min(1, opacity * factor)
        return tuple(round(a * alpha + b * (1 - alpha)) for a, b in zip(line_rgb, base))

    if pattern in ("ruled", "dot-ruled", "grid", "engineering", "cornell"):
        for py, index in positions(y, height):
            factor = (1.35 if index % 5 == 0 else .65) if pattern == "engineering" else 1
            draw.line((0, py, width, py), fill=color(factor), width=supersample)
    if pattern in ("grid", "engineering", "isometric"):
        for px, index in positions(x, width):
            factor = (1.35 if index % 5 == 0 else .65) if pattern == "engineering" else 1
            draw.line((px, 0, px, height), fill=color(factor), width=supersample)
    if pattern in ("dot", "dot-ruled"):
        dot_size = max(1, round((1.45 if pattern == "dot" else 1.15) * supersample))
        fill = color(1 if pattern == "dot" else 1.25)
        for px, _ in positions(x, width):
            for py, _ in positions(y, height):
                dx, dy = px - dot_size // 2, py - dot_size // 2
                draw.rectangle((dx, dy, dx + dot_size - 1, dy + dot_size - 1), fill=fill)
    if pattern == "isometric":
        rise = width * sqrt(3)
        for direction in (-1, 1):
            origin = (y - direction * x * sqrt(3)) % step
            for i in range(-ceil(rise / step), ceil((height + rise) / step) + 1):
                py = round(origin + i * step)
                draw.line((0, py, width, round(py + direction * rise)), fill=color(), width=supersample)
    if pattern == "cornell":
        margin = round(x + 140 * pixel_scale)
        draw.line((margin, 0, margin, height), fill=color(.78 if dark else .72, rgb if dark else (196, 108, 112)),
                  width=supersample)


def _paths(stroke):
    shape = stroke.get("snappedShape")
    if shape and shape.get("center") and "rx" in shape and "ry" in shape:
        angle = shape.get("angle", 0)
        center = shape["center"]
        points = []
        for index in range(145):
            theta = index * pi / 72
            x, y = shape["rx"] * cos(theta), shape["ry"] * sin(theta)
            points.append((center["x"] + x * cos(angle) - y * sin(angle),
                           center["y"] + x * sin(angle) + y * cos(angle)))
        return [points]
    if shape and shape.get("points"):
        points = [(point["x"], point["y"]) for point in shape["points"]]
        if shape["kind"] == "arrow" and len(points) >= 4:
            return [points[:2], [points[2], points[1], points[3]]]
        if shape["kind"] != "line":
            points.append(points[0])
        return [points]
    samples = stroke["points"]
    points = [(point["x"], point["y"]) for point in samples]
    smoothing = _opacity(stroke.get("brush", {}).get("smoothing"), 0)
    if smoothing >= .99 and len(points) > 1:
        return [[points[0], points[-1]]]
    weight = smoothing / 4
    if not weight or len(points) < 3:
        return [points]
    return [[points[0], *[tuple(value + weight * (before + after - 2 * value)
                               for before, value, after in zip(points[i - 1], points[i], points[i + 1]))
                          for i in range(1, len(points) - 1)], points[-1]]]


def _segments(stroke):
    brush = stroke.get("brush", {})
    color = _rgb(brush.get("color", "#172238"))
    size = max(0.01, brush.get("size", 2))
    opacity = min(1, max(0, brush.get("opacity", 1)))
    thinning = {"gel": .45, "fountain": .7, "pencil": .55}.get(brush.get("kind"), 0)
    for path in _paths(stroke):
        if not path:
            continue
        if not thinning or stroke.get("snappedShape"):
            yield path, size, color, opacity
            continue
        samples = stroke["points"]
        if len(path) == 2 and len(samples) > 2:
            samples = (samples[0], samples[-1])
        pressures = [_opacity(sample.get("pressure"), .5) for sample in samples]
        gamma = stroke.get("pressureGamma", 1)
        if len(path) == 1:
            yield path, size * (1 + thinning * (2 * pressures[0] ** gamma - 1)), color, opacity
        for i in range(1, len(path)):
            pressure = (pressures[i - 1] ** gamma + pressures[i] ** gamma) / 2
            yield path[i - 1:i + 1], size * (1 + thinning * (2 * pressure - 1)), color, opacity


def shape_paths(shape: Record) -> list[list[Point]]:
    """Return the canvas perimeter and any arrowhead in persisted shape coordinates."""
    x1, y1, x2, y2 = (shape[key] for key in ("x1", "y1", "x2", "y2"))
    x, right = sorted((x1, x2))
    y, bottom = sorted((y1, y2))
    width, height = right - x, bottom - y
    cx, cy = (x + right) / 2, (y + bottom) / 2
    kind = shape["kind"]
    rotation = shape.get("rotation", 0)
    if kind in ("line", "arrow"):
        paths = [[(x1, y1), (x2, y2)]]
        if kind == "arrow":
            direction = atan2(y2 - y1, x2 - x1)
            length = min(hypot(width, height) * .42, max(9, shape["strokeWidth"] * 4))
            wings = [(x2 - length * cos(direction + side), y2 - length * sin(direction + side))
                     for side in (-.5, .5)]
            paths.append([wings[0], (x2, y2), wings[1]])
    else:
        if kind == "ellipse":
            angles = [i * pi / 32 for i in range(64)]
            extrema = (atan2(-height * sin(rotation), width * cos(rotation)),
                       atan2(height * cos(rotation), width * sin(rotation)))
            angles.extend((angle + offset) % (2 * pi) for angle in extrema for offset in (0, pi))
            perimeter = [(cx + width / 2 * cos(angle), cy + height / 2 * sin(angle)) for angle in sorted(angles)]
        elif kind == "triangle":
            perimeter = [(cx, y), (right, bottom), (x, bottom)]
        elif kind == "rounded-rect":
            r = max(0, min(shape.get("cornerRadius", 8), width / 2, height / 2))
            centers = ((right - r, y + r), (right - r, bottom - r), (x + r, bottom - r), (x + r, y + r))
            perimeter = [(a + r * cos((corner - 1 + i / 8) * pi / 2),
                          b + r * sin((corner - 1 + i / 8) * pi / 2))
                         for corner, (a, b) in enumerate(centers) for i in range(9)]
        else:
            perimeter = [(x, y), (right, y), (right, bottom), (x, bottom)]
        paths = [[*perimeter, perimeter[0]]]
    if not rotation:
        return paths
    return [[_rotate_point(a, b, cx, cy, rotation) for a, b in path] for path in paths]


def _rotate_point(x, y, cx, cy, angle):
    dx, dy = x - cx, y - cy
    return (cx + dx * cos(angle) - dy * sin(angle), cy + dx * sin(angle) + dy * cos(angle))


def _round_line(draw, points, fill, width):
    if len(points) > 1:
        draw.line(points, fill=fill, width=width, joint="curve")
    radius = max(0, (width - 1) / 2)
    for x, y in (points[0], points[-1]):
        draw.ellipse((x - radius, y - radius, x + radius, y + radius), fill=fill)


def _dash_line(draw, points, fill, width, dash, gap, extent):
    phase = 0
    cycle = dash + gap
    for (x1, y1), (x2, y2) in zip(points, points[1:]):
        dx, dy = x2 - x1, y2 - y1
        length = hypot(dx, dy)
        if not length:
            continue
        low, high = 0, length
        for origin, motion, dimension in ((x1, dx, extent[0]), (y1, dy, extent[1])):
            if motion:
                ends = sorted(((-width - origin) * length / motion,
                               (dimension + width - origin) * length / motion))
                low, high = max(low, ends[0]), min(high, ends[1])
            elif not -width <= origin <= dimension + width:
                high = -1
        if high >= low:
            start = floor((low + phase) / cycle) * cycle - phase
            while start < high:
                a, b = max(0, start), min(length, start + dash)
                if a < b:
                    _round_line(draw, [(x1 + dx * d / length, y1 + dy * d / length) for d in (a, b)], fill, width)
                start += cycle
        phase = (phase + length) % cycle


def _shape_masks(image, shape, paths, box, pixel_scale, dark, muted, layer_opacity, local):
    closed = shape["kind"] not in ("line", "arrow")
    mask = closed and shape.get("maskReveal")
    covered = mask and not shape.get("revealed")
    fill_mode = shape.get("fillMode", "stroke")
    fill = _rgb(shape.get("fillColor") or shape.get("strokeColor"), "#E7DDC4" if mask else "#172238")
    guide = _rgb("#B8BEC5" if dark else "#55524B")
    opacity = _opacity(shape.get("opacity")) * layer_opacity * (.34 if muted else 1)
    extent = (box[2] - box[0], box[3] - box[1])

    def paint(color, alpha, trace):
        with Image.new("L", extent) as coverage:
            trace(ImageDraw.Draw(coverage), round(alpha * 255))
            image.paste(color, box, coverage)

    if closed and (mask or fill_mode != "stroke"):
        alpha = 1 if covered else .14 * layer_opacity if mask else opacity
        paint(fill, alpha, lambda draw, ink: draw.polygon(paths[0], fill=ink))
    if not covered and (mask or not closed or fill_mode != "fill"):
        border = guide if mask else fill if fill_mode == "fill" else _rgb(shape.get("strokeColor"))
        width = max(1, round(shape.get("strokeWidth", 2) * pixel_scale))

        def outline(draw, ink):
            for path in paths:
                if mask:
                    _dash_line(draw, path, ink, width, 5 * pixel_scale, 4 * pixel_scale, extent)
                else:
                    _round_line(draw, path, ink, width)

        paint(border, .64 * layer_opacity if mask else opacity, outline)
    if covered:
        def hatching(draw, ink):
            points = paths[0]
            sums = [x + y for x, y in points]
            low, high = min(sums), max(sums)
            step = max(8 * pixel_scale, (high - low) / 140)
            for index in range(min(140, round((high - low) / step))):
                level = low + (index + .5) * step
                crossings = [a[0] + (b[0] - a[0]) * (level - p) / (q - p)
                             for a, b, p, q in zip(points, points[1:], sums, sums[1:])
                             if min(p, q) <= level < max(p, q)]
                if len(crossings) >= 2:
                    left, right = min(crossings) + .5, max(crossings) - .5
                    if left < right:
                        draw.line((left, level - left, right, level - right), fill=ink,
                                  width=max(1, round(.7 * pixel_scale)))

        paint(guide, .16, hatching)
    if mask:
        x, right = sorted((shape["x1"], shape["x2"]))
        y, bottom = sorted((shape["y1"], shape["y2"]))
        width, height = right - x, bottom - y
        radius = min(7, width / 8, height / 8)
        if radius < 2:
            return
        cx, cy = x + width / 2, y + height / 2
        badge_x, badge_y = right - 1.5 * radius, y + 1.5 * radius
        kind = shape["kind"]
        if kind == "triangle":
            badge_x, badge_y = cx, bottom - 1.5 * radius
        elif kind == "ellipse":
            badge_y = cy
        elif kind == "rounded-rect":
            badge_x -= max(0, min(shape.get("cornerRadius", 8), width / 2, height / 2)) / 3
        rotation = shape.get("rotation", 0)
        bx, by = local([_rotate_point(badge_x, badge_y, cx, cy, rotation)])[0]
        r = radius * pixel_scale
        alpha = 1 if covered else layer_opacity
        paint(guide, .82 * alpha, lambda draw, ink: draw.ellipse((bx - r, by - r, bx + r, by + r), fill=ink))

        def eye(draw, ink):
            def point(dx, dy):
                return _rotate_point(bx + r * dx, by + r * dy, bx, by, rotation)

            perimeter = [point((2 * i / 16 - 1) * .64, side * .38 * sin(pi * i / 16))
                         for side, indices in ((-1, range(17)), (1, range(16, -1, -1))) for i in indices]
            width = max(1, round(r * .12))
            _round_line(draw, perimeter, ink, width)
            if covered:
                pupil = .17 * r
                draw.ellipse((bx - pupil, by - pupil, bx + pupil, by + pupil), fill=ink)
            else:
                _round_line(draw, [point(-.53, -.52), point(.53, .52)], ink, width)

        paint(fill if covered else _rgb("#F8F7F0"), .95 * alpha, eye)


def _object_geometry(item):
    values = tuple(item.get(key, 0) for key in ("x", "y", "width", "height", "rotation", "skew"))
    if not all(isinstance(value, (int, float)) and isfinite(value) for value in values):
        return None
    x, y, width, height, turn, skew = values
    if width <= 0 or height <= 0:
        return None
    return x, y, width, height, cos(turn), sin(turn), tan(skew)


def _object_bounds(item):
    geometry = _object_geometry(item)
    if geometry is None:
        return None
    x, y, width, height, cosine, sine, skew = geometry
    cx, cy = x + width / 2, y + height / 2
    corners = [(cx + (px + skew * py) * cosine - py * sine, cy + (px + skew * py) * sine + py * cosine)
               for px in (-width / 2, width / 2) for py in (-height / 2, height / 2)]
    xs, ys = zip(*corners)
    return min(xs), min(ys), max(xs), max(ys)


@lru_cache(maxsize=64)
def _font(size: int, bold: bool = False):
    candidates = (("C:/Windows/Fonts/msyhbd.ttc",
                   "/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc",
                   "/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc") if bold else ())
    candidates += ("/usr/share/fonts/truetype/wqy/wqy-microhei.ttc",
                   "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
                   "C:/Windows/Fonts/msyh.ttc", "C:/Windows/Fonts/simhei.ttf", "DejaVuSans.ttf")
    for candidate in candidates:
        try:
            return ImageFont.truetype(candidate, size=size)
        except OSError:
            continue
    return ImageFont.load_default(size=size)


def _wrap_text(text, font, width):
    for paragraph in text.splitlines():
        line = ""
        for word in paragraph.split(" "):
            candidate = f"{line} {word}" if line else word
            if font.getlength(candidate) <= width:
                line = candidate
                continue
            if line:
                yield line
                line = ""
            for char in word:
                if line and font.getlength(line + char) > width:
                    yield line
                    line = ""
                line += char
        yield line


def _read_raster(item, read_blob):
    data = (item.get("imageDataUrl") or item.get("imageSha256") or item.get("imageBlobHash")
            or item.get("blobHash") or item.get("sha256"))
    if not isinstance(data, str):
        return None
    try:
        if data.startswith(("data:image/png;base64,", "data:image/jpeg;base64,", "data:image/webp;base64,")):
            source = BytesIO(b64decode(data.partition(",")[2], validate=True))
        elif read_blob is not None and fullmatch(r"[a-f0-9]{64}", data):
            source = read_blob(data)
            if source is None:
                return None
            if isinstance(source, bytes):
                source = BytesIO(source)
        else:
            return None
        with Image.open(source, formats=("PNG", "JPEG", "WEBP")) as image:
            # Resize large embedded images before decoding them into four-channel cards.
            if image.width * image.height > 16_000_000:
                image.thumbnail((3072, 3072))
            return image.convert("RGBA")
    except (Base64Error, OSError, ValueError, Image.DecompressionBombError):
        return None


def _pill(draw, x, y, label, font, pad, height, fill, border, ink):
    label_width = ceil(font.getlength(label)) + 2 * pad
    draw.rounded_rectangle((x, y, x + label_width, y + height), radius=height / 2, fill=fill, outline=border)
    draw.text((x + pad, y + height / 2), label, font=font, anchor="lm", fill=ink)


def _card(item, kind, size, scale, dark, paper, read_blob):
    width, height = size
    if kind == "note":
        panel = Image.new("RGBA", size)
        draw = ImageDraw.Draw(panel)
        background = item.get("backgroundColor") or item.get("color") or ("#262A30" if dark else "#FFFFFF")
        border = "#546071" if dark else "#BCC7D4"
        draw.rounded_rectangle((0, 0, width - 1, height - 1), radius=max(1, round(4 * scale)),
                               fill=background, outline=border, width=max(1, round(scale)))
        text = str(item.get("content", ""))[:32_000]
        text = sub(r"(?m)^\s{0,3}(?:#{1,6}\s+|>\s*)|`|\*\*|__", "", text)
        text = sub(r"\[([^\]]+)\]\([^)]*\)", r"\1", text)
        if item.get("collapsed"):
            text = next(iter(text.splitlines()), "")
        padding = max(1, round(8 * scale))
        font_size = min(300, max(1, round(item.get("fontSize", 15) * scale)))
        font = _font(font_size)
        line_height = item.get("lineHeight", 1.45)
        if line_height == "paper":
            line_height = paper.get("spacing", 28) * scale / font_size
        step = max(1, round(font_size * line_height))
        # Notes use a stable dark-charcoal reading color on light cards.  A
        # caller may still opt into a light ink color on a dark paper tone.
        ink = _rgb(item.get("textColor"), "#F8F7F0" if dark else "#1E293B")
        y = padding
        if width > padding * 2:
            for line in _wrap_text(text, font, width - padding * 2):
                if y + font_size > height:
                    break
                draw.text((padding, y), line, fill=ink, font=font, anchor="lt")
                y += step
        return panel

    raster = _read_raster(item, read_blob)
    if raster is None:
        return None
    with raster:
        crop = item.get("crop") or {}
        if kind == "image" and crop.get("width", 0) > 0 and crop.get("height", 0) > 0:
            x, y = crop.get("x", 0), crop.get("y", 0)
            x0, y0 = max(0, x), max(0, y)
            x1, y1 = min(1, x + crop["width"]), min(1, y + crop["height"])
            if x1 > x0 and y1 > y0:
                region = (x0 * raster.width, y0 * raster.height, x1 * raster.width, y1 * raster.height)
                return raster.resize(size, Image.Resampling.LANCZOS, box=region)
        if kind == "image":
            return raster.resize(size, Image.Resampling.LANCZOS)
        panel = Image.new("RGBA", size, "white")
        with ImageOps.contain(raster, size, method=Image.Resampling.LANCZOS) as thumbnail:
            panel.alpha_composite(thumbnail, ((width - thumbnail.width) // 2, (height - thumbnail.height) // 2))
    draw = ImageDraw.Draw(panel)
    draw.rectangle((0, 0, width - 1, height - 1), outline="#A7B3C0", width=max(1, round(scale)))
    page = item.get("sourcePage", item.get("pageNumber"))
    if page is not None:
        font = _font(max(1, round(10 * scale)))
        pad = max(1, round(4 * scale))
        label = f"P.{page}"
        x = max(1, width - ceil(font.getlength(label)) - 3 * pad)
        _pill(draw, x, pad, label, font, pad, max(1, round(16 * scale)), "#F8FAFC", "#A7B3C0", "#29364B")
    return panel


def _draw_card(image, item, kind, transform, pixel_scale, dark, paper, read_blob, opacity):
    bounds = _object_bounds(item)
    if bounds is None:
        return
    clip = _pixel_bounds(image, transform, bounds, 0)
    if clip is None:
        return
    left, top, right, bottom = clip
    x, y, width, height, cosine, sine, skew = _object_geometry(item)
    center_x, center_y = transform((x + width / 2, y + height / 2))
    texture_scale = min(pixel_scale, 4096 / max(width, height), sqrt(4_000_000 / (width * height)))
    dims = (max(1, round(width * texture_scale)), max(1, round(height * texture_scale)))
    panel = _card(item, kind, dims, texture_scale, dark, paper, read_blob)
    if panel is None:
        return
    with panel:
        # Invert CSS rotate() skewX() about the card center and sample only visible pixels.
        rx, ry = panel.width / (width * pixel_scale), panel.height / (height * pixel_scale)
        a, b = (cosine + skew * sine) * rx, (sine - skew * cosine) * rx
        d, e = -sine * ry, cosine * ry
        dx, dy = left - center_x, top - center_y
        coeffs = (a, b, panel.width / 2 + a * dx + b * dy, d, e, panel.height / 2 + d * dx + e * dy)
        with panel.transform((right - left, bottom - top), Image.Transform.AFFINE, coeffs,
                             resample=Image.Resampling.BICUBIC) as card:
            mask = card.getchannel("A")
            if opacity < 1:
                mask = mask.point(lambda value: round(value * opacity))
            image.paste(card, (left, top), mask)


def overview_extent(strokes: Iterable[Record], *, page_size: Point | None = None, clips: Sequence[Record] = (),
                    images: Sequence[Record] = (), notes: Sequence[Record] = (),
                     spatial_badges: Sequence[Record] = (), include_page_margins: bool = False) -> tuple[Bounds, float]:
    if page_size and not include_page_margins:
        width, height = page_size
        return (0, 0, width, height), min(1, 1536 / max(width, height))
    boxes = [tuple(stroke["bbox"][key] for key in BOX_KEYS) for stroke in strokes]
    for item in (*clips, *images, *notes):
        bounds = _object_bounds(item)
        if bounds is not None:
            boxes.append(bounds)
    for badge in spatial_badges:
        if badge.get("bbox"):
            bbox = badge["bbox"]
            offset = badge.get("badgeOffset") or {}
            boxes.append((bbox["minX"] + offset.get("dx", 0), bbox["minY"] + offset.get("dy", 0),
                          bbox["maxX"] + offset.get("dx", 0) + 40, bbox["maxY"] + offset.get("dy", 0)))
    if page_size:
        # PDF annotations use the PDF origin even when ink is drawn in the workspace margins.
        x0, y0, x1, y1 = union_boxes([(0, 0, *page_size), *boxes])
        return (x0, y0, x1, y1), min(1, 1536 / max(x1 - x0, y1 - y0))
    x0, y0, x1, y1 = union_boxes(boxes) if boxes else (0, 0, 96, 64)
    width, height = max(x1 - x0, 1), max(y1 - y0, 1)
    scale = min(1, 1488 / max(width, height))
    return ((x0 - 24 / scale, y0 - 28 / scale, max(x1 + 24 / scale, x0 + 56 / scale),
             max(y1 + 24 / scale, y0 + 44 / scale)), scale)


def _render_order(strokes, highlight_since):
    if highlight_since is None:
        return ((stroke, False) for stroke in strokes)
    layers = [[], []]
    for stroke in strokes:
        timestamp = max(stroke.get("updatedAt", 0), stroke.get("createdAt", 0))
        is_recent = timestamp >= highlight_since
        layers[is_recent].append((stroke, not is_recent))
    return (item for layer in layers for item in layer)


def _muted_opacity(opacity):
    return max(.15, opacity * .28)


def _mark_color(mark, highlight_since, dark=False):
    if highlight_since is not None and mark.get("isRecent") is False:
        return "#B8C4D2" if dark else MUTED_MARK_COLOR
    return "#FF9EAB" if dark else MARK_COLOR


def _svg(strokes, transform, width, height, legend, highlight_since, background, dark, scale, composite=None):
    root = Element("svg", {"xmlns": "http://www.w3.org/2000/svg", "width": str(width), "height": str(height),
                           "viewBox": f"0 0 {width} {height}"})
    if composite is None:
        SubElement(root, "rect", {"width": "100%", "height": "100%", "fill": background})
    else:
        root.set("xmlns:xlink", "http://www.w3.org/1999/xlink")
        SubElement(root, "image", {"width": str(width), "height": str(height),
                                   "xlink:href": "data:image/png;base64," + composite})
    def number(value):
        return f"{value:.3f}"
    for stroke, muted in _render_order(strokes, highlight_since):
        parent = root
        for path, size, color, opacity in _segments(stroke):
            if muted:
                if parent is root:
                    # Apply translucency to the entire stroke so its samples cannot darken one another.
                    parent = SubElement(root, "g", {"opacity": str(_muted_opacity(opacity))})
                color, opacity = MUTED_INK_COLOR, 1
            points = [transform(point) for point in path]
            color_hex = "#%02x%02x%02x" % color
            if len(points) == 1:
                x, y = points[0]
                SubElement(parent, "circle", {"cx": number(x), "cy": number(y), "r": number(size * scale / 2),
                                             "fill": color_hex, "opacity": str(opacity)})
            else:
                SubElement(parent, "polyline", {"points": " ".join(f"{x:.3f},{y:.3f}" for x, y in points),
                                               "fill": "none", "stroke": color_hex, "stroke-width": number(size * scale),
                                               "stroke-linecap": "round", "stroke-linejoin": "round",
                                               "opacity": str(opacity)})
    for mark in legend:
        box = mark["bbox"]
        mark_color = _mark_color(mark, highlight_since, dark)
        x0, y0 = transform((box["minX"], box["minY"]))
        x1, y1 = transform((box["maxX"], box["maxY"]))
        SubElement(root, "rect", {"x": number(x0), "y": number(y0), "width": number(max(1, x1 - x0)),
                                   "height": number(max(1, y1 - y0)), "fill": "none", "stroke": mark_color,
                                   "stroke-width": "2"})
        label = mark["mark"]
        label_x = max(0, min(x0, width - 9 * len(label) - 6))
        label_y = max(0, y0 - 20)
        SubElement(root, "rect", {"x": number(label_x), "y": number(label_y), "width": str(9 * len(label) + 5),
                                   "height": "18", "fill": "#20252D" if dark else "white"})
        node = SubElement(root, "text", {"x": number(label_x + 2), "y": number(label_y + 14), "fill": mark_color,
                                        "font-family": "monospace", "font-size": "14", "font-weight": "bold"})
        node.text = label
    return tostring(root, encoding="unicode")


def _pixel_bounds(image, transform, bounds, padding):
    left, top = transform((bounds[0], bounds[1]))
    right, bottom = transform((bounds[2], bounds[3]))
    left, top = max(0, floor(left) - padding), max(0, floor(top) - padding)
    right, bottom = min(image.width, ceil(right) + padding), min(image.height, ceil(bottom) + padding)
    if right > left and bottom > top:
        return left, top, right, bottom


def _blend(image, color, box, mask, blend):
    if blend is None:
        image.paste(color, box, mask)
        return
    left, top, right, bottom = box
    # Large highlighter strokes should not allocate several full-page RGB images at once.
    step = max(1, 500_000 // (right - left))
    for row in range(top, bottom, step):
        end = min(row + step, bottom)
        tile = (left, row, right, end)
        with image.crop(tile) as base, Image.new("RGB", base.size, color) as ink:
            with blend(base, ink) as combined, mask.crop((0, row - top, right - left, end - top)) as coverage:
                image.paste(combined, tile, coverage)


def _draw_stroke(image, stroke, muted, opacity, transform, scale, dark):
    brush = stroke.get("brush", {})
    kind = brush.get("kind", "gel")
    size = max(.01, brush.get("size", 2))
    shape = stroke.get("shape")
    paths = shape_paths(shape) if shape else None
    bounds = tuple(stroke["bbox"][key] for key in BOX_KEYS)
    if paths:
        xs, ys = zip(*(point for path in paths for point in path))
        bounds = (min(xs), min(ys), max(xs), max(ys))
        size = shape.get("strokeWidth", size)
    padding = ceil(size * scale * (8 if kind == "neon" and not muted else .7)) + 2
    box = _pixel_bounds(image, transform, bounds, padding)
    if box is None:
        return
    left, top, right, bottom = box

    def local(path):
        return [(x - left, y - top) for x, y in map(transform, path)]

    if shape:
        _shape_masks(image, shape, [local(path) for path in paths], box, scale, dark, muted, opacity, local)
        return

    segments = [(local(path), width, color, alpha) for path, width, color, alpha in _segments(stroke)]
    if not segments:
        return
    color, alpha = segments[0][2:]
    if kind == "engineering" and brush.get("engineeringSubMode") == "arrow" and not stroke.get("snappedShape"):
        start, end = segments[0][0][0], segments[-1][0][-1]
        dx, dy = end[0] - start[0], end[1] - start[1]
        angle = atan2(dy, dx)
        length = min(size * scale * 4, hypot(dx, dy) * .6)
        wings = [(end[0] - length * cos(angle + side), end[1] - length * sin(angle + side)) for side in (-.45, .45)]
        segments.append(([wings[0], end, wings[1]], size, color, alpha))
    if muted:
        color, alpha = MUTED_INK_COLOR, _muted_opacity(alpha)
    alpha *= opacity

    def stroke_layer(ink, ratio, coverage, blur=0, blend=None):
        # One coverage mask per stroke prevents translucent samples from darkening one another.
        with Image.new("L", (right - left, bottom - top)) as mask:
            draw = ImageDraw.Draw(mask)
            for path, width, _, _ in segments:
                line_width = max(1, round(width * scale * ratio))
                value = round(alpha * coverage * 255)
                submode = brush.get("engineeringSubMode") if kind == "engineering" else None
                if submode in ("dashed", "dotted") and len(path) > 1:
                    dash, gap = (3 * width, 2 * width) if submode == "dashed" else (.01, 2.1 * width)
                    _dash_line(draw, path, value, line_width, max(.01, dash * scale), max(1, gap * scale), mask.size)
                else:
                    _round_line(draw, path, value, line_width)
            if blur:
                with mask.filter(ImageFilter.GaussianBlur(blur * size * scale)) as blurred:
                    _blend(image, ink, box, blurred, blend)
            else:
                _blend(image, ink, box, mask, blend)

    if kind == "neon" and not muted:
        if dark:
            stroke_layer(color, 2.1, .42, 2.8, ImageChops.add)
            stroke_layer(color, 1.05, .95, 1.1)
            stroke_layer((255, 255, 255), .38, .95)
        else:
            stroke_layer(color, 2.2, .24, 2.2)
            stroke_layer(color, 1.5, .38, 2.2)
            stroke_layer(color, 1, .95)
            stroke_layer(tuple(round(channel * .32 + 255 * .68) for channel in color), .34, .88)
    else:
        blend = (ImageChops.screen if dark else ImageChops.multiply) if kind == "highlighter" and not muted else None
        stroke_layer(color, 1, 1, blend=blend)


def _layer_stack(strokes, clips, images, notes, layers):
    by_id = {layer["id"]: layer for layer in layers}
    # Adding the first per-user AI layer must preserve the implicit paper/PDF
    # and tool layers of documents without a custom stack.
    original = {key for key, meta in by_id.items() if not meta.get("isAiLayer") or key == "ai-notes"}
    if not original or original == {"base", "main", "annotation", "ai-notes"}:
        stack = dict.fromkeys(LAYER_ORDER)
        for key in by_id:
            if key not in original:
                stack.setdefault(key)
    else:
        stack = dict.fromkeys(by_id)
    entries = {}
    for kind, items in (("image", images), ("clip", clips), ("stroke", strokes), ("note", notes)):
        for item in items:
            layer = item.get("layerId")
            if layer not in stack:
                if kind == "stroke":
                    brush = item.get("brush", {}).get("kind", "gel")
                    key = "shape" if item.get("shape") else "gel" if brush == "eraser" else brush
                    layer = f"tool:{key}"
                else:
                    layer = "tool:text" if kind == "note" else "tool:images"
                stack.setdefault(layer)
            entries.setdefault(layer, []).append((kind, item))
    for layer in stack:
        meta = by_id.get(layer, {})
        if meta.get("visible", True):
            yield layer, _opacity(meta.get("opacity")), entries.get(layer, ())


def _draw_spatial_badges(image, badges, transform, pixel_scale, supersample, dark):
    draw = ImageDraw.Draw(image)
    font = _font(12 * supersample)
    pad, height = 6 * supersample, 20 * supersample
    for badge in badges:
        bounds = badge.get("bbox")
        if not bounds:
            continue
        if _pixel_bounds(image, transform, tuple(bounds[key] for key in BOX_KEYS), height) is None:
            continue
        offset = badge.get("badgeOffset") or {}
        x, y = transform((bounds["minX"], bounds["maxY"]))
        x += offset.get("dx", 0) * pixel_scale
        y += offset.get("dy", 0) * pixel_scale + 3 * supersample
        label = str(badge.get("label") or "Link")[:100]
        max_width = min(image.width - pad * 2, 128 * supersample)
        if max_width <= 0:
            continue
        if font.getlength(label) > max_width:
            while label and font.getlength(label + "...") > max_width:
                label = label[:-1]
            label += "..."
        x = max(0, min(x, image.width - ceil(font.getlength(label)) - pad * 2))
        y = max(0, min(y, image.height - height - 1))
        fill, border, ink = ("#243849", "#628FAD", "#E4F1FA") if dark else ("#EFF6FD", "#9AB8D5", "#264C70")
        _pill(draw, x, y, label, font, pad, height, fill, border, ink)


def _draw_legend(image, transform, legend, highlight_since, dark, supersample):

    draw = ImageDraw.Draw(image)
    if legend:
        font = ImageFont.load_default(size=14 * supersample)
        for mark in legend:
            box = mark["bbox"]
            mark_color = _mark_color(mark, highlight_since, dark)
            left, top = transform((box["minX"], box["minY"]))
            right, bottom = transform((box["maxX"], box["maxY"]))
            draw.rectangle((left, top, max(right, left + supersample), max(bottom, top + supersample)),
                           outline=mark_color, width=2 * supersample)
            label = mark["mark"]
            label_width = ceil(draw.textlength(label, font=font)) + 6 * supersample
            label_x = max(0, min(left, image.width - label_width))
            label_y = max(0, top - 21 * supersample)
            draw.rectangle((label_x, label_y, label_x + label_width, label_y + 19 * supersample),
                           fill="#20252D" if dark else "white")
            draw.text((label_x + 3 * supersample, label_y), label, fill=mark_color, font=font)


def _png_base64(image, dpi=None):
    with BytesIO() as output:
        image.save(output, "PNG", **({"dpi": (dpi, dpi)} if dpi else {}))
        return b64encode(output.getbuffer()).decode("ascii")


AUTHOR_COLORS = ("#007AFF", "#FF3B30", "#34C759", "#AF52DE", "#FF9500", "#0891B2")


def _author_overlay(image, strokes, scale, origin, objects=()):
    """Draw high-resolution author bounds, tags, and a compact legend.

    ``scale`` is the canvas-to-bitmap scale, including the renderer's
    supersampling factor. Keeping all dimensions in that coordinate system
    means a tag remains the same crisp size after the final Retina reduction.
    """
    groups = {}
    for stroke in (*strokes, *objects):
        box = stroke.get("bbox") or _object_bounds(stroke) or {}
        if not all(key in box for key in BOX_KEYS):
            continue
        author = stroke.get("authorName") or stroke.get("authorUserId") or "Unknown"
        author_id = stroke.get("authorUserId") or author
        role = stroke.get("authorRole") or stroke.get("role")
        bounds = groups.setdefault(author, [box["minX"], box["minY"], box["maxX"], box["maxY"], 0, author_id, role])
        bounds[0], bounds[1] = min(bounds[0], box["minX"]), min(bounds[1], box["minY"])
        bounds[2], bounds[3] = max(bounds[2], box["maxX"]), max(bounds[3], box["maxY"])
        bounds[4] += 1
        if not bounds[6] and role:
            bounds[6] = role
    fonts = (Path("C:/Windows/Fonts/msyhbd.ttc"), Path("C:/Windows/Fonts/msyh.ttc"),
             Path("/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc"),
             Path("/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc"),
             Path("/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"))
    font_path = next((path for path in fonts if path.exists()), None)
    # 16px final text becomes 32px on the 2x working bitmap.
    font = ImageFont.truetype(str(font_path), max(12, round(8 * scale))) if font_path else ImageFont.load_default(size=max(12, round(8 * scale)))
    small_font = ImageFont.truetype(str(font_path), max(10, round(7 * scale))) if font_path else ImageFont.load_default(size=max(10, round(7 * scale)))
    overlay = Image.new("RGBA", image.size, (0, 0, 0, 0))
    draw = ImageDraw.Draw(overlay)
    padding = max(8, round(8 * scale))
    radius = max(8, round(6 * scale))
    border_width = max(2, round(scale))
    for index, (author, (x0, y0, x1, y1, count, author_id, role)) in enumerate(groups.items()):
        color = AUTHOR_COLORS[index % len(AUTHOR_COLORS)]
        left, top, right, bottom = (round((value - offset) * scale) for value, offset in zip((x0, y0, x1, y1), (*origin, *origin)))
        left, top, right, bottom = left - padding, top - padding, right + padding, bottom + padding
        draw.rounded_rectangle((left, top, right, bottom), radius=radius, fill=(*ImageColor.getrgb(color), 26),
                               outline=(*ImageColor.getrgb(color), 220), width=border_width)
        label = f"{author} · {count}"
        bounds = draw.textbbox((0, 0), label, font=font)
        tag_w, tag_h = bounds[2] - bounds[0] + 2 * padding, bounds[3] - bounds[1] + 2 * max(5, round(5 * scale))
        tag_x, tag_y = max(2, min(left, image.width - tag_w - 2)), max(2, min(top - tag_h, image.height - tag_h - 2))
        draw.rounded_rectangle((tag_x, tag_y, tag_x + tag_w, tag_y + tag_h), radius=tag_h // 2, fill=color)
        draw.text((tag_x + padding, tag_y + tag_h / 2), label, font=font, anchor="lm", fill="white")
    if groups:
        card_w = min(max(round(290 * scale / 2), round(280 * scale)), image.width - 2 * padding)
        row_h = max(round(30 * scale / 2), round(15 * scale))
        card_h = 2 * padding + row_h * len(groups)
        card_x, card_y = image.width - card_w - padding, image.height - card_h - padding
        draw.rounded_rectangle((card_x, card_y, card_x + card_w, card_y + card_h), radius=max(12, round(6 * scale)),
                               fill=(255, 255, 255, 235), outline=(15, 23, 42, 45), width=max(2, round(scale)))
        for index, (author, values) in enumerate(groups.items()):
            author_id, count, role = values[5], values[4], values[6]
            color = AUTHOR_COLORS[index % len(AUTHOR_COLORS)]
            y = card_y + padding + index * row_h
            swatch = max(10, round(5 * scale))
            draw.ellipse((card_x + padding, y + row_h // 2 - swatch, card_x + padding + 2 * swatch,
                          y + row_h // 2 + swatch), fill=color)
            role = role or ("owner" if str(author_id).casefold() in {"owner", "owner_id"} else "editor")
            role_label = str(role).lower()
            text_x = card_x + padding + 3 * swatch + padding // 2
            draw.text((text_x, y + row_h // 2), f"{author} · {count}", font=font, anchor="lm", fill="#1E293B")
            role_font = small_font
            role_width = ceil(role_font.getlength(role_label)) + padding
            role_x = card_x + card_w - padding - role_width
            draw.rounded_rectangle((role_x, y + (row_h - max(14, round(14 * scale / 2))) // 2,
                                    role_x + role_width, y + (row_h + max(14, round(14 * scale / 2))) // 2),
                                   radius=max(6, round(3 * scale)), fill=(226, 232, 240, 255))
            draw.text((role_x + padding // 2, y + row_h / 2), role_label, font=role_font, anchor="lm", fill="#334155")
    if image.mode == "RGBA":
        image.alpha_composite(overlay)
    else:
        image.paste(Image.alpha_composite(image.convert("RGBA"), overlay).convert("RGB"))


def render(strokes: Sequence[Record], box: Bounds, scale: float, *, legend: Sequence[Record] = (),
           dpi: int | None = None, svg: bool = False, highlight_since: int | None = None,
           paper: Record | None = None, pdf_page=None, page_size: Point | None = None,
           clips: Sequence[Record] = (), images: Sequence[Record] = (), notes: Sequence[Record] = (),
           spatial_badges: Sequence[Record] = (), read_image_blob: Callable[[str], BlobSource | None] | None = None,
           layers: Sequence[Record] = (), annotate_authors: bool = False,
           author_filter: str | None = None, layer_filter: str | None = None) -> Record:
    x0, y0, x1, y1 = box
    width, height = max(1, ceil((x1 - x0) * scale)), max(1, ceil((y1 - y0) * scale))
    if width > 8192 or height > 8192 or width * height > 24_000_000:
        raise ValueError("Region exceeds the image limit. Provide a smaller sub_box.")
    result = {"width": width, "height": height, "bbox": as_bbox(box)}
    paper = paper or {}
    default_background = PAPER_TONES.get(paper.get("tone"), PAPER_TONES["kokuyo"])[0] if paper else "white"
    background = "white" if pdf_page is not None else _paper_color(paper, "customBgColor", default_background)
    dark = _dark(background)
    def svg_transform(point):
        return ((point[0] - x0) * scale, (point[1] - y0) * scale)
    composite = bool(pdf_page is not None or clips or images or notes or spatial_badges or layers
                     or paper.get("pattern", "blank") != "blank" or any(
                         stroke.get("shape") or stroke.get("brush", {}).get("kind") in ("highlighter", "neon", "engineering")
                         for stroke in strokes))
    if svg and not composite:
        return {**result, "mimeType": "image/svg+xml", "svg": _svg(strokes, svg_transform, width, height, legend,
                                                                highlight_since, background, dark, scale)}

    supersample = 2 if width * height <= 2_000_000 else 1
    pixel_scale = scale * supersample

    def transform(point):
        return (point[0] - x0) * pixel_scale, (point[1] - y0) * pixel_scale

    with Image.new("RGB", (width * supersample, height * supersample), background) as image:
        for layer, opacity, entries in _layer_stack(strokes, clips, images, notes, layers):
            if not opacity:
                continue
            if layer == "base":
                if pdf_page is not None:
                    _pdf_underlay(image, pdf_page, page_size, box, pixel_scale, opacity)
                else:
                    _draw_paper(image, paper, box, pixel_scale, supersample, background, dark)
            ink = [entry for kind, entry in entries if kind == "stroke"]
            for kind, entry in entries:
                if kind != "stroke":
                    _draw_card(image, entry, kind, transform, pixel_scale, dark, paper, read_image_blob, opacity)
            for stroke, muted in _render_order(ink, highlight_since):
                _draw_stroke(image, stroke, muted, opacity, transform, pixel_scale, dark)
        if annotate_authors:
            _author_overlay(image, strokes, pixel_scale, (x0, y0), notes)
        _draw_spatial_badges(image, spatial_badges, transform, pixel_scale, supersample, dark)
        if not svg:
            _draw_legend(image, transform, legend, highlight_since, dark, supersample)
        if supersample > 1:
            with image.resize((width, height), Image.Resampling.LANCZOS) as reduced:
                encoded = _png_base64(reduced, dpi)
        else:
            encoded = _png_base64(image, dpi)
    if svg:
        return {**result, "mimeType": "image/svg+xml", "svg": _svg((), svg_transform, width, height, legend,
                                                                highlight_since, background, dark, scale, encoded)}
    return {**result, "mimeType": "image/png", "png_base64": encoded}
