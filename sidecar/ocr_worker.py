"""Local JSONL OCR worker used by the InkOS desktop shell and HTTP server.

Install server/requirements-ocr.txt. The Pix2Text MFR-1.5 formula model can
be pre-provisioned in pix2text/mfr/ with its ONNX files and tokenizer.
RapidLaTeXOCR accepts rapid-latex-ocr/{encoder,decoder,image_resizer}.onnx
and rapid-latex-ocr/tokenizer.json under the same model directory.

INKOS_OCR_MODEL_DIR defaults to models/ alongside this script.
INKOS_OCR_OFFLINE=1 restricts formula OCR to pre-provisioned or cached files.
INKOS_OCR_DEVICE selects auto, gpu, cuda, dml, or cpu (default auto).
"""

from __future__ import annotations

import argparse
import atexit
import base64
from contextlib import redirect_stdout
from dataclasses import dataclass
from decimal import Decimal, InvalidOperation
from functools import lru_cache
import io
import json
import logging
import os
from pathlib import Path
from queue import Empty, Queue
import re
import subprocess
import sys
from threading import Lock, RLock, Thread, Timer
from time import monotonic
from typing import TYPE_CHECKING
import unicodedata

if TYPE_CHECKING:
    from PIL import Image


MAX_IMAGE_EDGE = 2048
MAX_IMAGE_BASE64 = 8 * 1024 * 1024
PNG_DATA_URL = "data:image/png;base64,"
FORMULA_PADDING = 16
PRIMARY_FORMULA_ENGINE = "pix2text"
FORMULA_ENGINES = ("pix2text", "rapid-latex-ocr")
CPU_PROVIDER = "CPUExecutionProvider"
CUDA_PROVIDER = "CUDAExecutionProvider"
DML_PROVIDER = "DmlExecutionProvider"
GPU_PROVIDERS = (CUDA_PROVIDER, DML_PROVIDER)
LOGGER = logging.getLogger(__name__)


@dataclass(frozen=True)
class _LoadedEngine:
    recognizer: object
    providers: tuple[str, ...]


_engines: dict[str, _LoadedEngine] = {}
_engine_lock = RLock()


def decode_png(encoded):
    if not isinstance(encoded, str) or not encoded or len(encoded) > MAX_IMAGE_BASE64:
        raise ValueError("Expected a nonempty PNG image within the OCR size limit")

    data = base64.b64decode(encoded.removeprefix(PNG_DATA_URL), validate=True)
    # Check the PNG header before Pillow decompresses it.
    if len(data) < 24 or data[:16] != b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR":
        raise ValueError("Expected a PNG image")
    width = int.from_bytes(data[16:20], "big")
    height = int.from_bytes(data[20:24], "big")
    if not (0 < width <= MAX_IMAGE_EDGE and 0 < height <= MAX_IMAGE_EDGE):
        raise ValueError("OCR image exceeds the permitted pixel dimensions")

    from PIL import Image

    with Image.open(io.BytesIO(data), formats=("PNG",)) as image:
        return image.copy()


def _ink_crop(image: Image.Image) -> Image.Image | None:
    import numpy as np
    from PIL import Image

    if "A" in image.getbands() or "transparency" in image.info:
        foreground = image.convert("RGBA")
        image = Image.alpha_composite(Image.new("RGBA", image.size, "white"), foreground)

    luminance = np.asarray(image.convert("L"))
    # Sample the bright paper and estimate its level per row. A faint rule
    # spanning the crop lowers that row's baseline, while dark glyphs survive.
    sample_stride = max(1, image.width // 256)
    sampled_rows = luminance[:, ::sample_stride]
    paper = np.percentile(sampled_rows[::4], 90)
    row_levels = np.clip(np.percentile(sampled_rows, 65, axis=1), paper - 45, paper)
    darkness = row_levels.astype(np.int16)[:, None] - luminance

    # Discard low-contrast paper texture, preserving antialiasing around the ink.
    ink = darkness > 14
    rows = np.flatnonzero(ink.any(axis=1))
    if not rows.size:
        return None
    columns = np.flatnonzero(ink.any(axis=0))
    darkness = darkness[rows[0]:rows[-1] + 1, columns[0]:columns[-1] + 1]
    black_level = max(48, np.percentile(darkness[darkness > 14], 85))
    normalized = np.clip((darkness.astype(np.float32) - 14) / (black_level - 14), 0, 1)
    return Image.fromarray(np.rint(255 * (1 - normalized)).astype(np.uint8))


def _prepare(
    image: Image.Image, target_height: int, max_edge: int, padding: int, shrink: bool,
) -> Image.Image:
    import numpy as np
    from PIL import Image, ImageFilter, ImageOps

    ink = _ink_crop(image)
    if ink is None:
        return Image.new("RGB", (padding * 2, padding * 2), "white")

    if shrink and ink.height > target_height:
        ink_ratio = float((np.asarray(ink) < 180).mean())
        if ink_ratio < 0.018:
            ink = ImageOps.expand(ink, border=1, fill=255).filter(ImageFilter.MinFilter(3))

    height_scale = target_height / ink.height
    if not shrink:
        height_scale = max(1, height_scale)
    scale = min(height_scale, (max_edge - padding * 2) / max(ink.size))
    size = (max(1, round(ink.width * scale)), max(1, round(ink.height * scale)))
    if size != ink.size:
        ink = ink.resize(size, Image.Resampling.LANCZOS)
    return ImageOps.expand(ink, border=padding, fill=255).convert("RGB")


def preprocess_for_formula(image: Image.Image) -> Image.Image:
    """Crop and scale a single expression with room around its outer strokes."""
    return _prepare(image, target_height=128, max_edge=1024, padding=FORMULA_PADDING, shrink=True)


def preprocess_for_text(image: Image.Image) -> Image.Image:
    """Normalize contrast while preserving the scale of larger text blocks."""
    return _prepare(image, target_height=72, max_edge=2048, padding=16, shrink=False)


MAX_LATEX_LENGTH = 512
MAX_LATEX_OPERATIONS = 40
_EVALUATION_SECONDS = 1.65
_MATH_STARTUP_SECONDS = 12
_SYMBOLIC_INTEGRAL_SECONDS = 0.85
_MAX_QUADRATURE_EVALUATIONS = 6000
_SYNTAX_ERROR = "公式语法不完整或含不支持的符号，无法解析"
_UNSOLVABLE_ERROR = "暂无法求得该算式的值"
_INTEGRAL_ERROR = "数值积分超时或发散，暂无法求值"
_INDEFINITE_ERROR = "该不定积分无初等解析解，暂无法求值"
_LIMIT_ERROR = "极限不存在或发散，暂无法求值"
_SPECIAL_FUNCTIONS = (
    "erf erfc erfi Si Ci Shi Chi fresnels fresnelc Ei li expint gamma lowergamma uppergamma "
    "polylog hyper meijerg besselj bessely besseli besselk elliptic_k elliptic_e elliptic_f "
    "elliptic_pi LambertW zeta Integral RootSum CRootOf"
).split()
_COMMANDS = frozenset(
    "frac dfrac tfrac binom sqrt int partial sum lim to rightarrow longrightarrow sin cos tan sec csc cot arcsin "
    "arccos arctan sinh cosh tanh log lg ln exp pi infty times cdot div overline "
    "alpha beta gamma delta epsilon theta lambda mu rho sigma tau phi psi omega "
    "Gamma Delta Theta Lambda Sigma Phi Psi Omega lfloor rfloor lceil rceil".split()
)
_MATRIX = re.compile(
    r"(?P<prefix>\\det\s*|\|\s*)?\\begin\{(?P<kind>[pbvBV]?matrix)\}"
    r"(?P<body>.+?)\\end\{(?P=kind)\}(?P<bar>\s*\|)?",
    re.DOTALL,
)
_UNICODE_MATH = str.maketrans({"−": "-", "×": r"\times ", "÷": r"\div ",
                              "·": r"\cdot ", "∫": r"\int ", "∑": r"\sum ",
                              "π": r"\pi ", "∞": r"\infty "})


_FUNCTION_NAMES = (
    "arcsin", "arccos", "arctan", "sinh", "cosh", "tanh",
    "sin", "cos", "tan", "sec", "csc", "cot", "log", "ln", "exp",
)
_FUNCTION_SET = frozenset(_FUNCTION_NAMES)
_SPACED_FUNCTION = re.compile(
    r"(?<![A-Za-z\\])("
    + "|".join(r"\s*".join(name) for name in _FUNCTION_NAMES)
    + r")(?![A-Za-z])"
)
_SYMBOL_STYLE = re.compile(
    r"\\\\|\\(mathrm|mathbf|textsc|text|operatorname)\s*\{((?:[^{}\\]|\\[,;! ]|\{[A-Za-z0-9+\-.,\s]+\})*)\}"
)


def _replace_style_token(match: re.Match[str]) -> str:
    command = match[1]
    if not command:
        return match[0]
    inner = match[2].strip()
    if not inner:
        return " "
    if command == "operatorname":
        compact = re.sub(r"\\[,;! ]|\s+", "", inner)
        if compact in _FUNCTION_SET:
            return f" \\{compact} "
    return f" {inner} "


def _normalize_symbol_styles(latex: str) -> str:
    # Pix2Text often wraps variables, differentials, or spaced function names
    # in font/operator commands. Keep adjacent tokens separated when unwrapping.
    normalized = _SYMBOL_STYLE.sub(_replace_style_token, latex)
    return _SPACED_FUNCTION.sub(
        lambda match: " \\" + "".join(match[1].split()) + " ",
        normalized,
    )


_PLAIN_NUMBER = re.compile(r"[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?")


def _is_plain_constant_or_number(segment: str) -> bool:
    return bool(_PLAIN_NUMBER.fullmatch(segment.strip()))


def _is_single_lhs_identifier(segment: str) -> bool:
    segment = clean_latex(segment).replace(" ", "")
    identifier = r"(?:\\[A-Za-z]+|[A-Za-z]|[\u0370-\u03ff])(?:_\{?[A-Za-z0-9]+\}?)?"
    return bool(re.fullmatch(rf"{identifier}(?:\({identifier}\))?", segment))


def _select_expression_segment(segments: list[str]) -> str:
    non_empty = [segment.strip() for segment in segments if segment.strip()]
    if not non_empty:
        return ""
    if len(non_empty) == 1:
        return non_empty[0]
    if segments[-1].strip() == "":
        return non_empty[-1]
    if len(non_empty) >= 3:
        last = non_empty[-1]
        previous = non_empty[-2]
        if (_is_plain_constant_or_number(last)
                and not _is_plain_constant_or_number(previous)
                and not _is_single_lhs_identifier(previous)):
            return previous
        return last

    left, right = non_empty
    if _is_single_lhs_identifier(left) and not _is_single_lhs_identifier(right):
        return right
    return left


def _expression_side(latex):
    latex = latex.strip().translate(_UNICODE_MATH)
    for opening, closing in (("$$", "$$"), ("$", "$"), (r"\(", r"\)"), (r"\[", r"\]")):
        if latex.startswith(opening):
            if len(latex) < len(opening + closing) or not latex.endswith(closing):
                raise SyntaxError(_SYNTAX_ERROR)
            latex = latex[len(opening):-len(closing)].strip()
            break
    latex = re.sub(r"\\(?:displaystyle|textstyle|left|right)\b", "", latex)
    delimiters = []
    segments = []
    segment_start = 0
    for index, char in enumerate(latex):
        if char in "{([":
            delimiters.append(char)
            if len(delimiters) > 12:
                raise _Unsolvable()
        elif char in "})]":
            if not delimiters or delimiters.pop() != {"}": "{", ")": "(", "]": "["}[char]:
                raise SyntaxError(_SYNTAX_ERROR)
        elif (char == "=" and not delimiters
              and (index == 0 or latex[index - 1] not in "<>!")
              and (index + 1 == len(latex) or latex[index + 1] != "=")):
            segments.append(latex[segment_start:index])
            segment_start = index + 1
    if delimiters:
        raise SyntaxError(_SYNTAX_ERROR)
    segments.append(latex[segment_start:])
    latex = _select_expression_segment(segments)
    latex = clean_latex(latex)
    return re.sub(r"\\(?:qquad|quad)\b|\\[,;! ]|[\s~]+", " ", latex).strip()


def _compact_trig(expr, sympy, *, final=False):
    # Keep optional simplification within the evaluator's operation budget.
    operations = expr.count_ops()
    if not 0 < operations <= MAX_LATEX_OPERATIONS:
        return expr
    try:
        candidate = sympy.trigsimp(sympy.simplify(expr) if final else expr)
        if candidate.count_ops() <= operations and len(str(candidate)) <= len(str(expr)):
            return candidate
    except Exception:
        # Preserve a usable expression if the optional simplifier fails.
        pass
    return expr


def _pow_depth(node, sympy) -> int:
    if isinstance(node, sympy.Pow):
        return 1 + max(_pow_depth(arg, sympy) for arg in node.args)
    return max((_pow_depth(arg, sympy) for arg in getattr(node, "args", ())), default=0)


def _check_nested_power(node, exponent, sympy) -> None:
    if abs(exponent) <= 1:
        return
    inner_powers = []
    for power in node.base.atoms(sympy.Pow):
        if power.exp.is_number:
            inner_exponent = power.exp.doit()
            if inner_exponent.is_real and abs(inner_exponent) > 1:
                inner_powers.append(inner_exponent)
    if not inner_powers:
        return
    if not node.free_symbols:
        if any(abs(exponent * inner) > 64 for inner in inner_powers):
            raise _Unsolvable()
        return
    if abs(exponent) > 12 or any(abs(exponent * inner) > 36 for inner in inner_powers):
        raise _Unsolvable()


class _Unsolvable(ValueError):
    pass


class _BudgetExpired(BaseException):
    """Unwind SymPy even if an integration method catches Exception."""


def _run_before(deadline, operation, *args, **kwargs):
    previous_trace = sys.gettrace()
    events = 0

    def check_time(frame, event, arg):
        nonlocal events
        events += 1
        if events % 32 == 0 and monotonic() >= deadline:
            raise _BudgetExpired()
        return check_time

    if monotonic() >= deadline:
        raise _BudgetExpired()
    sys.settrace(check_time)
    try:
        result = operation(*args, **kwargs)
        if monotonic() >= deadline:
            raise _BudgetExpired()
        return result
    finally:
        sys.settrace(previous_trace)


_HIGHER_DERIVATIVE = re.compile(
    r"\\(?:frac|dfrac|tfrac)\s*\{\s*(?P<operator>d|\\partial)\s*\^\s*"
    r"(?:\{(?P<braced>\d+)\}|(?P<bare>\d))\s*\}\s*"
    r"\{\s*(?P=operator)\s*(?P<variable>[A-Za-z])\s*\^\s*"
    r"(?:\{(?P<denominator_braced>\d+)\}|(?P<denominator_bare>\d))\s*\}"
)


def _expand_derivative(match):
    order = int(match["braced"] or match["bare"])
    if order != int(match["denominator_braced"] or match["denominator_bare"]):
        raise SyntaxError(_SYNTAX_ERROR)
    if not 1 <= order <= 6:
        raise _Unsolvable()
    operator, variable = match.group("operator", "variable")
    return (rf"\frac{{{operator}}}{{{operator} {variable}}}" + " ") * order


def _replace_constants(node, constants, sympy):
    if not node.args:
        return constants.get(node, node)
    if isinstance(node, (sympy.Integral, sympy.Sum, sympy.Limit, sympy.Derivative)):
        if isinstance(node, sympy.Derivative):
            variables = node.variables
        elif isinstance(node, sympy.Limit):
            variables = (node.args[1],)
        else:
            variables = node.variables
        scoped = {key: value for key, value in constants.items() if key not in variables}
        body = _replace_constants(node.args[0], scoped, sympy)
        if isinstance(node, sympy.Limit):
            variable, point, direction = node.args[1:]
            return sympy.Limit(body, variable, _replace_constants(point, constants, sympy), direction)
        if isinstance(node, sympy.Derivative):
            return sympy.Derivative(body, *node.variable_count)
        limits = [
            (variable, *(_replace_constants(bound, constants, sympy) for bound in bounds))
            for variable, *bounds in node.limits
        ]
        return node.func(body, *limits)
    args = tuple(_replace_constants(arg, constants, sympy) for arg in node.args)
    if args == node.args:
        return node
    if isinstance(node, (sympy.Add, sympy.Mul, sympy.Pow)):
        return node.func(*args, evaluate=False)
    return node.func(*args)


def _parse_scalar(latex, sympy, parse_latex):
    if not re.fullmatch(r"[A-Za-z0-9\\{}()[\].,+*/^_=!|' -]+", latex):
        raise SyntaxError(_SYNTAX_ERROR)
    if set(re.findall(r"\\([A-Za-z]+)", latex)) - _COMMANDS:
        raise SyntaxError(_SYNTAX_ERROR)
    if re.search(r"\d{9}", latex):
        raise _Unsolvable()

    try:
        expr = parse_latex(_HIGHER_DERIVATIVE.sub(_expand_derivative, latex), strict=True)
    except (SyntaxError, _Unsolvable):
        raise
    except Exception as exc:
        raise SyntaxError(_SYNTAX_ERROR) from exc
    if not isinstance(expr, sympy.Expr):
        raise SyntaxError(_SYNTAX_ERROR)
    if expr.count_ops() > MAX_LATEX_OPERATIONS:
        raise _Unsolvable()

    constants = {sympy.Symbol("pi"): sympy.pi, sympy.Symbol("e"): sympy.E}
    constants.update({literal: sympy.Rational(str(literal)) for literal in expr.atoms(sympy.Float)})
    expr = _replace_constants(expr, constants, sympy)

    # Inspect unevaluated operators before asking SymPy to compute them.
    for node in sympy.postorder_traversal(expr):
        if isinstance(node, sympy.Pow):
            exponent = node.exp
            if _pow_depth(node, sympy) > 3 or any(
                not isinstance(part, (sympy.Number, sympy.NumberSymbol, sympy.Symbol,
                                      sympy.Add, sympy.Mul, sympy.Pow))
                for part in sympy.preorder_traversal(exponent)
            ):
                raise _Unsolvable()
            if exponent.is_number:
                exponent = exponent.doit()
                if exponent.is_real is not True or (abs(exponent) <= 64) is not sympy.S.true:
                    raise _Unsolvable()
                _check_nested_power(node, exponent, sympy)
        elif node.func in (sympy.factorial, sympy.binomial):
            if any(not isinstance(arg, sympy.Integer) or abs(arg) > 100 for arg in node.args):
                raise _Unsolvable()
        elif isinstance(node, sympy.Sum):
            if any(
                len(limit) != 3
                or not all(
                    isinstance(bound, sympy.Symbol)
                    or (isinstance(bound, sympy.Integer) and abs(bound) <= 1000)
                    for bound in limit[1:]
                )
                for limit in node.limits
            ) or any(arg.has(sympy.Sum, sympy.Integral, sympy.Limit) for arg in node.args):
                raise _Unsolvable()
        elif isinstance(node, sympy.Integral):
            if len(node.limits) != 1 or any(arg.has(sympy.Sum, sympy.Integral, sympy.Limit) for arg in node.args):
                raise _Unsolvable()
        elif isinstance(node, sympy.Limit):
            if not isinstance(node.args[1], sympy.Symbol) or any(
                arg.has(sympy.Sum, sympy.Integral, sympy.Limit) for arg in node.args
            ):
                raise _Unsolvable()
        elif isinstance(node, sympy.Derivative) and sum(count for _, count in node.variable_count) > 6:
            raise _Unsolvable()

    return expr


def _parse_matrix(match, sympy, parse_latex):
    prefix, kind, body, bar = match.group("prefix", "kind", "body", "bar")
    if bool(prefix and prefix.startswith("|")) != bool(bar):
        raise SyntaxError(_SYNTAX_ERROR)
    rows = [row.split("&") for row in body.strip().removesuffix(r"\\").split(r"\\")]
    if len(rows) > 6 or len(rows[0]) > 6 or any(len(row) != len(rows[0]) for row in rows):
        raise _Unsolvable()
    matrix = sympy.Matrix([[_parse_scalar(cell.strip(), sympy, parse_latex) for cell in row]
                           for row in rows])
    return matrix, bool(prefix or kind == "vmatrix")


def _numeric_value(expr):
    if expr.is_Integer:
        return str(expr)
    if not (expr.is_number and expr.is_real and expr.is_finite):
        return None
    try:
        approximate = Decimal(str(expr.evalf(40)))
    except InvalidOperation:
        return None
    if approximate.adjusted() > 30:
        return format(approximate, ".6E")
    decimal = format(approximate, ".6f").rstrip("0").rstrip(".")
    return "0" if decimal == "-0" else decimal


def _is_finite_real(expr):
    return expr.is_number and expr.is_real is True and expr.is_finite is True


def _finite_integral_bounds(integral):
    if len(integral.limits[0]) == 3:
        lower, upper = (bound.doit() for bound in integral.limits[0][1:])
        if _is_finite_real(lower) and _is_finite_real(upper):
            return lower, upper
    return None


def _quadrature(integral, bounds, sympy, deadline):
    import mpmath

    variable = integral.variables[0]
    if integral.function.free_symbols - {variable}:
        raise _Unsolvable(_INTEGRAL_ERROR)
    lower, upper = bounds
    if lower == upper:
        return sympy.S.Zero
    oscillatory = integral.function.has(sympy.sin, sympy.cos, sympy.tan, sympy.sec, sympy.csc, sympy.cot)
    if oscillatory and abs(upper - lower) > 500:
        raise TimeoutError()

    start, end = sorted(bounds, key=lambda bound: bound.evalf())
    domain = sympy.Interval(start, end)
    singularities = sympy.singularities(integral.function, variable, domain=domain)
    if singularities is not sympy.S.EmptySet and not isinstance(singularities, sympy.FiniteSet):
        raise _Unsolvable(_INTEGRAL_ERROR)
    interior = sorted((point for point in singularities if point not in bounds),
                      key=lambda point: point.evalf())
    if len(interior) > 16:
        raise _Unsolvable(_INTEGRAL_ERROR)
    points = [start, *interior, end]
    function = sympy.lambdify(variable, integral.function, "mpmath", dummify=True, docstring_limit=0)
    evaluations = 0

    def checked_function(point):
        nonlocal evaluations
        evaluations += 1
        if evaluations > _MAX_QUADRATURE_EVALUATIONS or monotonic() >= deadline:
            raise TimeoutError()
        value = function(point)
        if not mpmath.isfinite(value) or abs(mpmath.im(value)) >= mpmath.mpf("1e-9"):
            raise _Unsolvable(_INTEGRAL_ERROR)
        return mpmath.re(value)

    def integrate_segments(precision):
        with mpmath.workdps(precision):
            endpoints = [mpmath.mpf(str(point.evalf(precision))) for point in points]
            values = []
            for left, right in zip(endpoints, endpoints[1:]):
                value, error = mpmath.quad(checked_function, [left, right], error=True)
                if not mpmath.isfinite(value) or not mpmath.isfinite(error):
                    raise _Unsolvable(_INTEGRAL_ERROR)
                if error > mpmath.mpf("1e-17") * max(mpmath.mpf(1), abs(value)):
                    raise _Unsolvable(_INTEGRAL_ERROR)
                values.append(value)
            return values

    first = integrate_segments(28)
    second = integrate_segments(40)
    with mpmath.workdps(40):
        for low, high in zip(first, second):
            if abs(low - high) > mpmath.mpf("1e-16") * max(mpmath.mpf(1), abs(high)):
                raise _Unsolvable(_INTEGRAL_ERROR)
        value = mpmath.fsum(second)
        if lower != start:
            value = -value
        return sympy.Float(str(value), 15)


def _integral_value(integral, sympy, special, deadline):
    bounds = _finite_integral_bounds(integral)

    def integrate():
        simplified = _compact_trig(integral.function, sympy)
        return sympy.Integral(simplified, *integral.limits).doit()

    try:
        value = (integrate() if bounds is None else _run_before(
            min(monotonic() + _SYMBOLIC_INTEGRAL_SECONDS, deadline - 0.45), integrate,
        ))
    except (_BudgetExpired, TimeoutError):
        if bounds is None:
            raise
        value = None
    except Exception:
        if bounds is None:
            raise
        value = None
    if value is not None and value.has(sympy.nan, sympy.zoo, sympy.oo, -sympy.oo):
        raise _Unsolvable(_INTEGRAL_ERROR if len(integral.limits[0]) != 1 else _INDEFINITE_ERROR)
    if value is not None and not (bounds is not None and value.has(*special)):
        return value, False
    try:
        return _quadrature(integral, bounds, sympy, deadline), True
    except (_BudgetExpired, TimeoutError, _Unsolvable):
        raise
    except Exception as exc:
        raise _Unsolvable(_INTEGRAL_ERROR) from exc


def _format_evaluation(expr, sympy, *, approximate, indefinite):
    if approximate and isinstance(expr, sympy.Expr):
        numeric = _numeric_value(expr)
        if numeric is None:
            raise _Unsolvable(_INTEGRAL_ERROR)
        return {"exact": numeric, "numeric": numeric, "latex": rf"\approx {numeric}", "approximate": True}
    exact = str(expr)
    if len(exact) > 4096:
        raise _Unsolvable()
    if indefinite:
        exact = exact.replace("**", "^").replace("log(", "ln(")
        latex = sympy.latex(expr, ln_notation=True)
        return {"exact": f"{exact} + C", "latex": f"{latex} + C"}
    result = {"exact": exact}
    if isinstance(expr, sympy.MatrixBase):
        numeric_rows = [[_numeric_value(cell) for cell in row] for row in expr.tolist()]
        if all(cell is not None for row in numeric_rows for cell in row):
            result["numeric"] = "[" + ", ".join("[" + ", ".join(row) + "]"
                                               for row in numeric_rows) + "]"
    else:
        numeric = _numeric_value(expr)
        if numeric is not None:
            result["numeric"] = numeric
    return result


def _evaluation_failure(status, message):
    return {"exact": None, "numeric": None, "evalStatus": status, "evalError": message}


def _timeout_result(latex):
    is_integral = r"\int" in latex or "∫" in latex
    return _evaluation_failure("timeout", _INTEGRAL_ERROR if is_integral else "公式求值超时，暂无法求值")


def _evaluate_latex_in_worker(latex, deadline):
    try:
        import sympy
        from sympy.parsing.latex import parse_latex

        source = _expression_side(latex)
        matrix = _MATRIX.fullmatch(source)
        expr, determinant = (_parse_matrix(matrix, sympy, parse_latex) if matrix
                             else (_parse_scalar(source, sympy, parse_latex), False))
        special = tuple(getattr(sympy, name) for name in _SPECIAL_FUNCTIONS)
        integrals = expr.atoms(sympy.Integral)
        indefinite = bool(integrals) and all(len(item.limits[0]) == 1 for item in integrals)
        approximate = False
        replacements = {}
        for integral in sorted(integrals, key=sympy.default_sort_key):
            value, used_quadrature = _integral_value(integral, sympy, special, deadline)
            replacements[integral] = value
            approximate |= used_quadrature
        has_limit = expr.has(sympy.Limit)
        try:
            evaluated = expr.xreplace(replacements).doit()
        except (NotImplementedError, ValueError) as exc:
            if has_limit:
                raise _Unsolvable(_LIMIT_ERROR) from exc
            raise
        if determinant:
            evaluated = evaluated.det()
        if has_limit and evaluated.has(
            sympy.Limit, sympy.AccumBounds, sympy.oo, -sympy.oo, sympy.nan, sympy.zoo,
        ):
            raise _Unsolvable(_LIMIT_ERROR)
        if indefinite and evaluated.has(*special, sympy.nan, sympy.zoo):
            raise _Unsolvable(_INDEFINITE_ERROR)
        if evaluated.has(sympy.Integral, sympy.Derivative, sympy.Sum, sympy.nan, sympy.zoo):
            raise _Unsolvable(_INTEGRAL_ERROR if integrals else _UNSOLVABLE_ERROR)
        if isinstance(evaluated, sympy.MatrixBase):
            evaluated = evaluated.applyfunc(lambda cell: _compact_trig(cell, sympy, final=True))
        else:
            evaluated = _compact_trig(evaluated, sympy, final=True)
        result = _format_evaluation(
            evaluated, sympy, approximate=approximate,
            indefinite=indefinite and isinstance(expr, sympy.Expr),
        )
        if monotonic() >= deadline:
            raise TimeoutError()
        return {**result, "evalStatus": "ok", "evalError": None}
    except SyntaxError:
        return _evaluation_failure("syntax_error", _SYNTAX_ERROR)
    except (_BudgetExpired, TimeoutError):
        return _timeout_result(latex)
    except _Unsolvable as exc:
        return _evaluation_failure("unsolvable", str(exc) or _UNSOLVABLE_ERROR)
    except Exception:
        return _evaluation_failure("unsolvable", _UNSOLVABLE_ERROR)


class _MathWorker:
    def __init__(self):
        # A Windows venv python.exe can launch a second interpreter. Start it
        # directly so killing and reaping this process also stops SymPy.
        interpreter = sys._base_executable if sys.platform == "win32" else sys.executable
        env = dict(os.environ, PYTHONPATH=os.pathsep.join(path for path in sys.path if path))
        self.process = subprocess.Popen(
            [interpreter, "-B", "-S", str(Path(__file__).resolve()), "--evaluate-worker"],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, env=env, encoding="utf-8",
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        self.responses = Queue()
        self.startup_timer = Timer(_MATH_STARTUP_SECONDS, self.process.kill)
        self.startup_timer.daemon = True
        self.startup_timer.start()
        self.reader = Thread(target=self._read, daemon=True)
        self.reader.start()
        self.ready = False

    def _read(self):
        try:
            for line in self.process.stdout:
                response = json.loads(line)
                if response == "ready":
                    self.startup_timer.cancel()
                self.responses.put(response)
        except (OSError, ValueError):
            if self.process.poll() is None:
                self.process.kill()
        finally:
            self.startup_timer.cancel()
            self.process.wait()
            self.responses.put(None)

    def _receive(self, deadline):
        try:
            response = self.responses.get(timeout=max(0, deadline - monotonic()))
        except Empty as exc:
            raise TimeoutError() from exc
        if response is None:
            raise EOFError()
        return response

    def wait_until_ready(self, deadline):
        if not self.ready:
            self.ready = self._receive(deadline) == "ready"
            if not self.ready:
                raise EOFError()

    def evaluate(self, latex, deadline):
        self.wait_until_ready(deadline)
        remaining = deadline - monotonic()
        if remaining <= 0:
            raise TimeoutError()
        self.process.stdin.write(json.dumps([latex, remaining]) + "\n")
        self.process.stdin.flush()
        return self._receive(deadline)

    def close(self):
        self.startup_timer.cancel()
        self.startup_timer.join()
        if self.process.poll() is None:
            self.process.kill()
        self.process.wait()
        self.reader.join()
        self.process.stdin.close()
        self.process.stdout.close()


_math_lock = Lock()
_math_worker: _MathWorker | None = None


@atexit.register
def _close_math_worker():
    global _math_worker
    if _math_worker is not None:
        _math_worker.close()
        _math_worker = None


def _warm_math_worker():
    global _math_worker
    try:
        _math_worker = _MathWorker()
        _math_worker.wait_until_ready(monotonic() + _MATH_STARTUP_SECONDS)
    except (OSError, EOFError, TimeoutError):
        _close_math_worker()


def _serve_math_worker():
    try:
        import sympy
        from sympy.parsing.latex import parse_latex

        # Load ANTLR and SymPy's lazy integration modules before accepting work.
        parse_latex("0", strict=True)
        x = sympy.Symbol("x")
        sympy.Integral(x**2 * sympy.sin(x), (x, 0, 1)).doit()
        _compact_trig(sympy.sin(x)**2 + sympy.cos(x)**2, sympy, final=True)
    except ImportError:
        return
    print(json.dumps("ready"), flush=True)
    for line in sys.stdin:
        latex, budget = json.loads(line)
        deadline = monotonic() + max(0.0, float(budget))
        with redirect_stdout(sys.stderr):
            result = _evaluate_latex_in_worker(latex, deadline)
        print(json.dumps(result), flush=True)


def evaluate_latex_detailed(latex: str) -> dict:
    """Evaluate LaTeX within a wall-clock budget and report the outcome."""
    global _math_worker
    if not isinstance(latex, str) or not latex.strip() or len(latex) > MAX_LATEX_LENGTH:
        return _evaluation_failure("syntax_error", _SYNTAX_ERROR)
    deadline = monotonic() + _EVALUATION_SECONDS
    if not _math_lock.acquire(timeout=_EVALUATION_SECONDS):
        return _timeout_result(latex)
    try:
        if monotonic() >= deadline:
            return _timeout_result(latex)
        if _math_worker is None:
            _math_worker = _MathWorker()
        return _math_worker.evaluate(latex, deadline)
    except TimeoutError:
        # Keep a replacement that is still importing. It has no request to cancel.
        if _math_worker is not None and _math_worker.ready:
            _close_math_worker()
        return _timeout_result(latex)
    except (OSError, EOFError):
        _close_math_worker()
        return _evaluation_failure("unsolvable", _UNSOLVABLE_ERROR)
    finally:
        _math_lock.release()


def evaluate_latex(latex: str) -> dict | None:
    """Return the successful result in the legacy shape."""
    result = evaluate_latex_detailed(latex)
    if result.pop("evalStatus") != "ok":
        return None
    result.pop("evalError")
    return result


def _requested_device() -> str:
    return os.environ.get("INKOS_OCR_DEVICE", "").strip().lower() or "auto"


def _provider_candidates(device: str, available: list[str]) -> tuple[str, ...]:
    preferences = {
        "auto": GPU_PROVIDERS,
        "gpu": GPU_PROVIDERS,
        "cuda": (CUDA_PROVIDER,),
        "dml": (DML_PROVIDER,),
        "cpu": (),
    }
    if device not in preferences:
        LOGGER.warning("Unknown INKOS_OCR_DEVICE %r. Using auto.", device)
    preferred = preferences.get(device, GPU_PROVIDERS)
    if device in {"gpu", "cuda", "dml"} and not any(p in available for p in preferred):
        LOGGER.warning("OCR device %s is unavailable. Using CPU.", device)
    return (*(provider for provider in preferred if provider in available), CPU_PROVIDER)


def get_runtime_status() -> dict:
    try:
        import onnxruntime as ort
    except (ImportError, OSError):
        available = []
    else:
        available = ort.get_available_providers()
    return {
        "requestedDevice": _requested_device(),
        "availableProviders": available,
        "activeProviders": {name: list(engine.providers) for name, engine in _engines.copy().items()},
        "primaryFormulaEngine": PRIMARY_FORMULA_ENGINE,
    }


@lru_cache(maxsize=1)
def _preload_cuda():
    import onnxruntime as ort

    if sys.platform == "win32" and hasattr(ort, "preload_dlls"):
        try:
            ort.preload_dlls()
        except (OSError, RuntimeError) as exc:
            LOGGER.warning("Could not preload CUDA libraries: %s", exc)


def _session_options(provider: str, *, cpu_mem_arena: bool = True):
    import onnxruntime as ort

    options = ort.SessionOptions()
    options.intra_op_num_threads = 4
    options.inter_op_num_threads = 1
    options.enable_cpu_mem_arena = cpu_mem_arena
    options.add_session_config_entry("session.intra_op.allow_spinning", "0")
    options.add_session_config_entry("session.inter_op.allow_spinning", "0")
    if provider == DML_PROVIDER:
        options.enable_mem_pattern = False
        options.execution_mode = ort.ExecutionMode.ORT_SEQUENTIAL
    return options


def _provider_options(provider: str) -> dict:
    if provider == CUDA_PROVIDER:
        # Exhaustive autotuning adds startup work for these small OCR crops.
        return {"cudnn_conv_algo_search": "HEURISTIC"}
    return {}


def _load_rapid_engine(engine: str):
    if engine == "rapidocr":
        from rapidocr_onnxruntime import RapidOCR

        recognizer = RapidOCR(intra_op_num_threads=1, inter_op_num_threads=1)
        wrappers = (recognizer.text_det.infer, recognizer.text_cls.infer, recognizer.text_rec.session)
        paths = [wrapper.session._model_path for wrapper in wrappers]
    else:
        import rapid_latex_ocr

        model_root, offline = _model_settings()
        names = {
            "image_resizer_path": "image_resizer.onnx",
            "encoder_path": "encoder.onnx",
            "decoder_path": "decoder.onnx",
            "tokenizer_json": "tokenizer.json",
        }
        provisioned = model_root / engine
        cached = Path(rapid_latex_ocr.__file__).parent / "models"
        paths = {}
        for parameter, filename in names.items():
            for directory in (provisioned, cached):
                path = directory / filename
                if path.is_file():
                    paths[parameter] = path
                    break
            else:
                if offline:
                    raise FileNotFoundError(f"RapidLaTeXOCR model file missing: {filename}")
        recognizer = rapid_latex_ocr.LaTeXOCR(**paths)
        wrappers = (recognizer.image_resizer, recognizer.encoder_decoder.encoder,
                    recognizer.encoder_decoder.decoder.session)
        paths = [recognizer.image_resizer_path, recognizer.encoder_path, recognizer.decoder_path]
    return recognizer, zip(wrappers, paths)


def _model_settings():
    root = Path(os.environ.get("INKOS_OCR_MODEL_DIR", Path(__file__).parent / "models")).resolve()
    offline = os.environ.get("INKOS_OCR_OFFLINE", "").lower() in {"1", "true", "yes"}
    return root, offline


@lru_cache(maxsize=1)
def _configure_torch():
    import torch

    # Formula generation's host-side token operations are small. Avoid a
    # separate Torch thread pool spinning between ONNX calls and requests.
    torch.set_num_threads(1)


def _load_pix2text(provider: str):
    _configure_torch()
    from pix2text.latex_ocr import LatexOCR

    model_root, offline = _model_settings()
    model_dir = model_root / "pix2text" / "mfr"
    if not all((model_dir / name).is_file() for name in (
        "config.json", "encoder_model.onnx", "decoder_model.onnx", "tokenizer.json",
        "preprocessor_config.json",
    )):
        from huggingface_hub import snapshot_download

        model_dir = snapshot_download(
            "breezedeus/pix2text-mfr-1.5",
            revision="1cef9f0bdcd6a4c63df7de1311fb0894593340cc",
            cache_dir=model_root / "huggingface",
            local_files_only=offline,
            allow_patterns=["*.onnx", "*.json"],
        )

    recognizer_class = LatexOCR
    if provider == CUDA_PROVIDER:
        from optimum.onnxruntime import ORTModelForVision2Seq
        from torch import device as torch_device
        from transformers import TrOCRProcessor

        class CudaLatexOCR(LatexOCR):
            def _init_model(self, model_backend, model_dir, more_processor_config, more_model_config):
                processor = TrOCRProcessor.from_pretrained(model_dir, **more_processor_config)
                model = ORTModelForVision2Seq.from_pretrained(
                    model_dir, use_cache=False, use_io_binding=False, **more_model_config,
                )
                # Optimum's model.to('cpu') switches the execution provider.
                # Keep ORT on CUDA and use host tensors for Torch generation.
                for part in model.parts:
                    part._device = torch_device(self.device)
                return model, processor

        recognizer_class = CudaLatexOCR

    return recognizer_class(
        model_name="mfr-1.5",
        model_backend="onnx",
        device="cpu",
        model_dir=str(model_dir),
        more_model_configs={"local_files_only": True, "provider": provider,
                            "provider_options": _provider_options(provider),
                            "session_options": _session_options(provider)},
        more_processor_configs={"local_files_only": True, "use_fast": False},
    )


def _initialize_engine(engine: str, provider: str) -> _LoadedEngine:
    import onnxruntime as ort

    if provider == CUDA_PROVIDER:
        _preload_cuda()
    if engine == PRIMARY_FORMULA_ENGINE:
        recognizer = _load_pix2text(provider)
        sessions = [part.session for part in recognizer.model.parts]
    else:
        recognizer, wrappers = _load_rapid_engine(engine)
        sessions = []
        # The pinned wrappers lack a session-options hook. Keep their model
        # setup and replace only their ONNX sessions, including on CPU.
        for wrapper, path in wrappers:
            wrapper.session = ort.InferenceSession(
                str(path), sess_options=_session_options(provider, cpu_mem_arena=False),
                providers=[(provider, _provider_options(provider))],
            )
            sessions.append(wrapper.session)

    providers = tuple(dict.fromkeys(p for session in sessions for p in session.get_providers()))
    if any(session.get_providers()[:1] != [provider] for session in sessions):
        raise RuntimeError(f"ONNX Runtime did not initialize {provider} for every {engine} session")
    for session in sessions:
        # Keep ORT's CPU kernel placement, but handle session-level fallback
        # here so every session in an engine and its reported status agree.
        session.disable_fallback()
    return _LoadedEngine(recognizer, providers)


def load_engine(engine: str):
    if engine not in ("rapidocr", *FORMULA_ENGINES):
        raise ValueError("Unsupported OCR engine")
    with _engine_lock:
        if engine not in _engines:
            import onnxruntime as ort

            for provider in _provider_candidates(_requested_device(), ort.get_available_providers()):
                try:
                    _engines[engine] = _initialize_engine(engine, provider)
                except Exception as exc:
                    if provider == CPU_PROVIDER:
                        raise
                    LOGGER.warning("OCR engine %s could not initialize %s: %s", engine, provider, exc)
                else:
                    break
        return _engines[engine].recognizer


def _run_engine(engine, inference):
    recognizer = load_engine(engine)
    try:
        return inference(recognizer)
    except Exception as exc:
        with _engine_lock:
            active = _engines.get(engine)
            if active is None or (active.recognizer is recognizer and active.providers[0] == CPU_PROVIDER):
                raise
            if active.recognizer is recognizer:
                LOGGER.warning("OCR engine %s failed on %s. Retrying on CPU: %s",
                               engine, active.providers[0], exc)
                _engines[engine] = _initialize_engine(engine, CPU_PROVIDER)
            cpu_recognizer = _engines[engine].recognizer
        return inference(cpu_recognizer)


def clean_latex(latex: str) -> str:
    latex = re.sub(r"\\displaystyle(?![A-Za-z])\s*", "", latex).strip()
    for start, end in (("$$", "$$"), ("$", "$"), (r"\(", r"\)"), (r"\[", r"\]")):
        if len(latex) >= len(start) + len(end) and latex.startswith(start) and latex.endswith(end):
            latex = latex[len(start):-len(end)].strip()
            break
    latex = re.sub(r"[\s~]+", " ", _normalize_symbol_styles(latex)).strip()
    latex = re.sub(r"(?<=\d)[ \t]+(?=\d)", "", latex)
    if re.search(r"\\int(?![A-Za-z])", latex):
        latex = re.sub(r"(?<![A-Za-z\\])d\s+([A-Za-z])(?=[\s=,.;)}\]]|$)", r"d\1", latex)
    return latex


_BAR = r"(?:\||\\vert(?![A-Za-z]))"
_BARE_BAR_OPERANDS = re.compile(rf"(?:^|[=+*/-])\s*{_BAR}\s*[+*/-]\s*{_BAR}\s*(?=[=+*/-]|$)")


def _infer_formula(image: Image.Image, engine: str) -> str:
    return _run_engine(engine, lambda recognizer: _predict_formula(image, engine, recognizer))


def _predict_formula(image: Image.Image, engine: str, recognizer) -> str:
    if engine == "pix2text":
        from PIL import ImageOps

        pad = FORMULA_PADDING
        ink = image.crop((pad, pad, image.width - pad, image.height - pad))
        # MFR-1.5 resizes to 384x384; keep side margins minimal so wide
        # handwritten expressions retain horizontal resolution across the grid.
        margin = max(2, round(ink.height * 0.02))
        wide = ImageOps.expand(ink, border=(margin, margin), fill="white")
        latex = clean_latex(recognizer.recognize(wide)["text"])
        if _BARE_BAR_OPERANDS.search(latex):
            # Retry when a vertical stroke was read as a bar standing alone
            # beside an operator. Extra vertical space changes its proportions.
            tall = ImageOps.expand(ink, border=(round(ink.width * 0.12), round(ink.height * 0.75)), fill="white")
            alternative = clean_latex(recognizer.recognize(tall)["text"])
            if _looks_like_math(alternative) and not _BARE_BAR_OPERANDS.search(alternative):
                return alternative
        return latex

    import numpy as np

    prediction, _elapsed = recognizer(np.asarray(image))
    return clean_latex(prediction)


def _recognize_formula(image: Image.Image, preferred_engine: str) -> str:
    prepared = preprocess_for_formula(image)
    if prepared.getextrema()[0] == (255, 255):
        return ""
    failures = []
    for engine in (preferred_engine, *(name for name in FORMULA_ENGINES if name != preferred_engine)):
        try:
            latex = _infer_formula(prepared, engine)
        except Exception as exc:
            LOGGER.warning("Formula OCR engine %s failed: %s", engine, exc)
            failures.append(exc)
        else:
            if latex:
                return latex
    if len(failures) == len(FORMULA_ENGINES):
        raise FileNotFoundError("Local formula OCR engines are unavailable") from failures[-1]
    return ""


def _recognize_text(image: Image.Image) -> str:
    import numpy as np

    prepared = preprocess_for_text(image)
    if prepared.getextrema()[0] == (255, 255):
        return ""
    bgr = np.asarray(prepared)[:, :, ::-1].copy()
    items, _elapsed = _run_engine("rapidocr", lambda recognizer: recognizer(bgr))
    lines = []
    last_top = last_bottom = 0
    for box, text, _score in items or []:
        text = text.strip()
        if not text:
            continue
        top = min(point[1] for point in box)
        bottom = max(point[1] for point in box)
        overlap = min(bottom, last_bottom) - max(top, last_top)
        same_line = lines and overlap > 0.5 * min(bottom - top, last_bottom - last_top)
        if same_line:
            lines[-1].append(text)
        else:
            lines.append([text])
        last_top, last_bottom = top, bottom
    return "\n".join(" ".join(line) for line in lines)


def _looks_like_math(latex: str) -> bool:
    if re.search(r"\\(?:int|sum|prod|frac|dfrac|sqrt|lim|partial|begin|det)(?![A-Za-z])", latex):
        return True
    operator = r"\\(?:cdot|times|div|leq|geq|neq)(?![A-Za-z])"
    if not re.search(rf"[+*/=^_<>×÷−-]|{operator}", latex):
        return False
    variables = re.sub(rf"{operator}|\\(?:pi|alpha|beta|theta)(?![A-Za-z])", " x ", latex)
    return not re.search(r"[A-Za-z]{2,}", variables) and bool(re.search(r"[A-Za-z0-9]", variables))


def _recognize_auto(image: Image.Image, engine: str) -> tuple[str, str]:
    text_error = None
    try:
        text = _recognize_text(image)
    except (ImportError, FileNotFoundError) as exc:
        text_error = exc
        text = ""

    normalized_text = unicodedata.normalize("NFKC", text)
    has_math_hint = re.search(r"[∫∑√=^_+×÷]", normalized_text)
    # Preserve detected words unless the text recognizer also sees math symbols.
    if not has_math_hint and re.search(r"[^\W\d_]{3,}", normalized_text):
        return text, ""

    try:
        latex = _recognize_formula(image, engine)
    except FileNotFoundError:
        if text_error:
            raise text_error
        return text, ""
    if _looks_like_math(latex):
        return latex, latex
    return text or latex, ""


def recognize(request):
    if not isinstance(request, dict):
        raise ValueError("Expected an OCR request object")
    cluster_id = request.get("clusterId")
    if not isinstance(cluster_id, str) or not 0 < len(cluster_id) <= 256:
        raise ValueError("Expected a valid cluster ID")
    engine = request.get("engine", "rapidocr")
    if engine not in ("rapidocr", "auto", *FORMULA_ENGINES):
        raise ValueError("Unsupported OCR engine")
    mode = request.get("mode")
    if mode not in (None, "formula", "text", "auto"):
        raise ValueError("Unsupported OCR mode")

    image = decode_png(request.get("imageBase64"))
    formula_engine = engine if engine in FORMULA_ENGINES else PRIMARY_FORMULA_ENGINE
    result = {"clusterId": cluster_id}
    if mode == "text" or (mode is None and engine == "rapidocr"):
        result["text"] = _recognize_text(image)
    elif mode == "auto" or (mode is None and engine == "auto"):
        text, latex = _recognize_auto(image, formula_engine)
        result["text"] = text
        if latex:
            result["latex"] = latex
    else:
        latex = _recognize_formula(image, formula_engine)
        result.update(text=latex, latex=latex)

    if request.get("evaluate") is True:
        evaluated = evaluate_latex_detailed(result.get("latex", ""))
        result["evalStatus"] = evaluated.pop("evalStatus")
        result["evalError"] = evaluated.pop("evalError")
        if result["evalStatus"] == "ok":
            result["evaluated"] = evaluated
    return result


def serve(stdin, stdout, recognize_request=recognize):
    for line in stdin:
        request = None
        try:
            request = json.loads(line)
            with redirect_stdout(sys.stderr):
                response = recognize_request(request)
        except Exception as exc:
            cluster_id = request.get("clusterId") if isinstance(request, dict) else None
            response = {"clusterId": cluster_id, "error": str(exc)}
        print(json.dumps(response, ensure_ascii=True), file=stdout, flush=True)


def self_test():
    from PIL import Image

    source = io.BytesIO()
    Image.new("RGB", (16, 8), "white").save(source, format="PNG")
    png = base64.b64encode(source.getvalue()).decode("ascii")
    request = {"clusterId": "C1", "engine": "rapidocr", "imageBase64": png}
    assert decode_png(png).size == (16, 8)
    assert decode_png(PNG_DATA_URL + png).size == (16, 8)
    assert recognize(request) == {"clusterId": "C1", "text": ""}
    output = io.StringIO()
    serve(io.StringIO("invalid\n" + json.dumps(request)), output,
          lambda item: {"clusterId": item["clusterId"], "text": "InkOS"})
    invalid, valid = (json.loads(line) for line in output.getvalue().splitlines())
    assert "error" in invalid and valid == {"clusterId": "C1", "text": "InkOS"}
    print("InkOS OCR worker self-test passed")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--self-test", action="store_true")
    parser.add_argument("command", nargs="?", choices=("serve",), default="serve")
    if parser.parse_args().self_test:
        self_test()
    else:
        _warm_math_worker()
        serve(sys.stdin, sys.stdout)


if __name__ == "__main__":
    if sys.argv[1:] == ["--evaluate-worker"]:
        _serve_math_worker()
    else:
        main()
else:
    # Exclude interpreter and parser startup from individual request budgets.
    _warm_math_worker()
