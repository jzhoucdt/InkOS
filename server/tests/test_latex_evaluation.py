from concurrent.futures import ThreadPoolExecutor
from time import monotonic

import pytest

from sidecar.ocr_worker import (
    _evaluate_latex_in_worker,
    _expression_side,
    clean_latex,
    evaluate_latex,
    evaluate_latex_detailed,
)

sympy = pytest.importorskip("sympy")
mpmath = pytest.importorskip("mpmath")
pytest.importorskip("antlr4")

TRIG_IDENTITY_INTEGRAL = r"\int_0^5 (\sin^2 x + \cos^2 x)(x^2 - 1) dx"
POWER_ANTIDERIVATIVE = {"exact": "x^3/3 + C", "latex": r"\frac{x^{3}}{3} + C"}
INTEGRATION_ERROR = "数值积分超时或发散，暂无法求值"


@pytest.mark.parametrize(
    ("source", "expected"),
    [
        ("1 + 1 = 2", {"exact": "2", "numeric": "2"}),
        (r"\lambda = \frac{3\lambda}{\frac{15000}{3}} = \frac{6 \times 10^{-6} \times 0.3}{3}",
         {"exact": "3/5000000", "numeric": "0.000001"}),
        (r"\lambda = \frac{d \sin\theta_3}{3} = \frac{6 \times 10^{-6} \times 0.3}{3} =",
         {"exact": "3/5000000", "numeric": "0.000001"}),
        (r"\lambda = \frac{6 \times 10^{-6} \times 0.3}{3}",
         {"exact": "3/5000000", "numeric": "0.000001"}),
        (r"v_0 = 2 + 3 \times 4", {"exact": "14", "numeric": "14"}),
        (r"\lambda = 1 + 1 = 2", {"exact": "2", "numeric": "2"}),
        ("0.1 + 0.2", {"exact": "3/10", "numeric": "0.3"}),
        (r"\int_{1}^{5} x^{2} d x =", {"exact": "124/3", "numeric": "41.333333"}),
        (r"$\displaystyle\int x^2\,\mathrm{d}x$", POWER_ANTIDERIVATIVE),
        (r"\frac{d}{dx}x^3", {"exact": "3*x**2"}),
        (r"\sum_{i=1}^{5} i", {"exact": "15", "numeric": "15"}),
        (r"\begin{pmatrix}1&2\\3&4\end{pmatrix}",
         {"exact": "Matrix([[1, 2], [3, 4]])", "numeric": "[[1, 2], [3, 4]]"}),
        (r"\det\begin{bmatrix}1&2\\3&4\end{bmatrix}", {"exact": "-2", "numeric": "-2"}),
    ],
)
def test_evaluate_latex(source, expected):
    assert evaluate_latex(source) == expected


def test_expression_side_keeps_only_the_computed_rightmost_derivation_segment():
    assert _expression_side(r"\lambda = \frac{d \sin\theta_3}{3} = \frac{6 \times 10^{-6} \times 0.3}{3}") == (
        r"\frac{6 \times 10^{-6} \times 0.3}{3}"
    )


@pytest.mark.parametrize("suffix", ["", " ="])
def test_trig_identity_definite_integral(suffix):
    assert evaluate_latex(TRIG_IDENTITY_INTEGRAL + suffix) == {
        "exact": "110/3", "numeric": "36.666667",
    }


def test_trig_identity_is_simplified_before_integration(monkeypatch):
    integrate = sympy.Integral.doit
    integrands = []

    def record_integrand(integral, **hints):
        integrands.append(integral.function)
        return integrate(integral, **hints)

    monkeypatch.setattr(sympy.Integral, "doit", record_integrand)
    result = _evaluate_latex_in_worker(r"\int (\sin^2 x + \cos^2 x)x^2 dx", monotonic() + 3)
    assert result == {**POWER_ANTIDERIVATIVE, "evalStatus": "ok", "evalError": None}
    assert integrands == [sympy.Symbol("x") ** 2]


@pytest.mark.parametrize(
    ("source", "expected"),
    [
        (r"\sin^2 x + \cos^2 x", {"exact": "1", "numeric": "1"}),
        (r"1 - \sin^2 x", {"exact": "cos(x)**2"}),
        (r"\cosh^2 x - \sinh^2 x", {"exact": "1", "numeric": "1"}),
        (r"\begin{pmatrix}\sin^2 x + \cos^2 x&2\\3&4\end{pmatrix}",
         {"exact": "Matrix([[1, 2], [3, 4]])", "numeric": "[[1, 2], [3, 4]]"}),
    ],
)
def test_trig_identity_symbolic_results(source, expected):
    assert evaluate_latex(source) == expected


def test_final_simplification_preserves_compact_expression(monkeypatch):
    x = sympy.Symbol("x")
    monkeypatch.setattr(sympy, "trigsimp", lambda _: sympy.sin(x) * (1 + sympy.cos(x)))
    result = _evaluate_latex_in_worker(r"\sin x", monotonic() + 3)
    assert result == {"exact": "sin(x)", "evalStatus": "ok", "evalError": None}


def test_final_simplification_timeout_preserves_expression(monkeypatch):
    def timed_out(_):
        raise TimeoutError

    monkeypatch.setattr(sympy, "simplify", timed_out)
    result = _evaluate_latex_in_worker(r"\sin x", monotonic() + 3)
    assert result == {"exact": "sin(x)", "evalStatus": "ok", "evalError": None}


@pytest.mark.parametrize(
    ("source", "normalized", "expected"),
    [
        (r"\int_{0}^{5} \textsc{x} ~ d \textsc{x}", r"\int_{0}^{5} x dx",
         {"exact": "25/2", "numeric": "12.5"}),
        (r"\int_{0}^{5} \mathrm{x}^{2} \, d \mathrm{x}", r"\int_{0}^{5} x ^{2} \, dx",
         {"exact": "125/3", "numeric": "41.666667"}),
        (r"\int_{1}^{5} \mathbf{x^{2}} \, d \mathbf{x}", r"\int_{1}^{5} x^{2} \, dx",
         {"exact": "124/3", "numeric": "41.333333"}),
        (r"\textsc{x}\times\mathrm{x}", r"x \times x", {"exact": "x**2"}),
        (r"\sin\mathrm{x}", r"\sin x", {"exact": "sin(x)"}),
        (r"\int_{0}^{5} x \mathrm{\, dx}", r"\int_{0}^{5} x \, dx",
         {"exact": "25/2", "numeric": "12.5"}),
    ],
)
def test_pix2text_symbol_styles_normalize_for_evaluation(source, normalized, expected):
    assert clean_latex(source) == normalized
    assert evaluate_latex(source) == expected
    assert evaluate_latex(normalized) == expected


def test_pix2text_wide_trig_integral_normalizes_and_evaluates():
    source = r"\int_{0}^{5} \mathrm{ x^2 s i n} \, \mathrm{x } \operatorname{c o s} \mathrm{ x dx}"
    normalized = r"\int_{0}^{5} x^2 \sin \, x \cos x dx"
    assert clean_latex(source) == normalized
    for candidate in (source, normalized):
        result = evaluate_latex(candidate)
        assert result is not None
        assert result["numeric"] == "4.334287"
        expected = sympy.sympify("5*sin(5)*cos(5)/2 - 6*cos(5)**2 - 1/4 + 25*sin(5)**2/4")
        assert sympy.simplify(sympy.sympify(result["exact"]) - expected) == 0


def test_spaced_digits_and_normal_nested_powers_evaluate():
    spaced = r"\int_{0}^{1 0 0 0 0 0 0} \left( \sin^{2} x+\cos^{2} x \right)^{2} dx"
    assert clean_latex(spaced) == r"\int_{0}^{1000000} \left( \sin^{2} x+\cos^{2} x \right)^{2} dx"
    assert evaluate_latex(spaced) == {"exact": "1000000", "numeric": "1000000"}
    assert evaluate_latex(r"\int_0^{1000000} (\sin^2 x + \cos^2 x)^2 dx") == {
        "exact": "1000000", "numeric": "1000000",
    }
    assert evaluate_latex(r"(x^2 + 1)^2") == {"exact": "(x**2 + 1)**2"}


@pytest.mark.parametrize(
    "source", [
        "", r"\int_{1}^{5}", r"\input{file}", r"\mathbf{\input{file}}",
        "__import__('os')", "2^{2^{64}}", r"(2^{30})^{30}", r"((((x^2)^2)^2)^2)",
        r"\mathbf{x^{100000000}}",
        "(" * 12 + r"\mathbf{x}" + ")" * 12,
    ],
)
def test_unsupported_latex_returns_none(source):
    assert evaluate_latex(source) is None
    detail = evaluate_latex_detailed(source)
    assert detail["evalStatus"] in {"syntax_error", "unsolvable"}
    assert detail["evalError"]


@pytest.mark.parametrize(
    "source",
    ["", r"\int_{1}^{5}", r"\input{file}", r"\frac{1}{x", "x+", "x" * 513],
)
def test_detailed_syntax_errors(source):
    detail = evaluate_latex_detailed(source)
    assert detail["evalStatus"] == "syntax_error"
    assert detail["evalError"]
    assert detail["exact"] is detail["numeric"] is None


@pytest.mark.parametrize("source", [r"x^{65}", r"x^{-65}", r"x^{40+40}", r"x^{100000000}"])
def test_numeric_exponents_over_the_safety_limit_are_unsolvable(source):
    assert evaluate_latex_detailed(source)["evalStatus"] == "unsolvable"


@pytest.mark.parametrize(
    ("source", "integrand", "upper"),
    [
        (r"\int_0^1 e^{-x^2} dx", lambda x: mpmath.exp(-x**2), 1),
        (r"\int_0^5 x \sin x \ln x \, dx", lambda x: x * mpmath.sin(x) * mpmath.log(x), 5),
        (
            r"\int_0^5 (x^2 + 2x) \cdot 5x \sin x \ln x \, dx",
            lambda x: (x**2 + 2 * x) * 5 * x * mpmath.sin(x) * mpmath.log(x),
            5,
        ),
    ],
)
def test_definite_integral_numeric_fallback(source, integrand, upper):
    result = evaluate_latex_detailed(source)
    with mpmath.workdps(40):
        expected = f"{float(mpmath.quad(integrand, [0, upper])):.6f}"
    assert result == {
        "exact": expected,
        "numeric": expected,
        "latex": rf"\approx {expected}",
        "approximate": True,
        "evalStatus": "ok",
        "evalError": None,
    }


def test_numeric_fallback_after_symbolic_timeout(monkeypatch):
    calls = []

    def stalled_integration(integral, **_hints):
        calls.append(integral)
        stop = monotonic() + 2.5
        while monotonic() < stop:
            pass
        pytest.fail("symbolic integration exceeded its share of the evaluation budget")

    monkeypatch.setattr(sympy.Integral, "doit", stalled_integration)
    result = _evaluate_latex_in_worker(r"\int_0^1 e^{-x^2} dx", monotonic() + 1.8)
    assert len(calls) == 1
    assert result["evalStatus"] == "ok"
    assert result["exact"] == "0.746824"
    assert result["approximate"] is True


def test_large_oscillatory_integral_returns_within_timeout():
    source = r"\int_0^{100000} (x^2 + 2x) 5x \sin x \ln x \, dx"
    started = monotonic()
    result = evaluate_latex_detailed(source)
    elapsed = monotonic() - started
    assert elapsed < 2.5, f"evaluation took {elapsed:.3f}s"
    assert result["evalStatus"] in {"timeout", "unsolvable"}
    assert result["evalError"] == INTEGRATION_ERROR
    assert result["exact"] is result["numeric"] is None


def test_evaluation_from_concurrent_request_threads():
    sources = [r"\int_0^1 e^{-x^2} dx", r"\frac{d}{dx}(x^3)"]
    with ThreadPoolExecutor(max_workers=2) as executor:
        results = list(executor.map(evaluate_latex_detailed, sources))
    assert [(result["evalStatus"], result["exact"]) for result in results] == [
        ("ok", "0.746824"),
        ("ok", "3*x**2"),
    ]


@pytest.mark.parametrize(
    "source",
    [
        r"\int_0^1 \frac{1}{x} dx",
        r"\int_0^1 \frac{1}{x^2} dx",
        r"\int_{-1}^1 \frac{1}{x^2} dx",
        r"\int_{-1}^1 \frac{1}{x} dx",
    ],
)
def test_divergent_definite_integral(source):
    assert evaluate_latex_detailed(source) == {
        "exact": None,
        "numeric": None,
        "evalStatus": "unsolvable",
        "evalError": INTEGRATION_ERROR,
    }


@pytest.mark.parametrize(
    ("source", "expected"),
    [
        (r"\int x^2 dx", POWER_ANTIDERIVATIVE),
        (r"\int \sin x \, dx", {"exact": "-cos(x) + C"}),
        (r"\int \frac{1}{x} dx", {"exact": "ln(x) + C"}),
        (r"\int e \, de", {"exact": "e^2/2 + C"}),
    ],
)
def test_indefinite_integral_adds_constant(source, expected):
    result = evaluate_latex_detailed(source)
    assert result["evalStatus"] == "ok"
    assert result["evalError"] is None
    for key, value in expected.items():
        assert result[key] == value
    assert result["latex"].endswith(" + C")
    assert "numeric" not in result


def test_exponential_antiderivative_uses_eulers_number():
    result = evaluate_latex_detailed(r"\int e^x dx")
    assert result["evalStatus"] == "ok"
    assert result["exact"] in {"e^x + C", "exp(x) + C"}
    assert result["latex"] == r"e^{x} + C"


def test_non_elementary_indefinite_integral_is_unsolvable():
    result = evaluate_latex_detailed(r"\int e^{-x^2} dx")
    assert result["evalStatus"] == "unsolvable"
    assert "不定积分" in result["evalError"]
    assert result["exact"] is result["numeric"] is None


@pytest.mark.parametrize(
    ("source", "expected"),
    [
        (r"e^{-x^2}", "exp(-x**2)"),
        (r"e^{-x}", "exp(-x)"),
        (r"e^{2*x}", "exp(2*x)"),
        (r"2^{x+1}", "2**(x + 1)"),
        (r"x^{n+1}", "x**(n + 1)"),
        (r"(1 + \frac{1}{x})^x", "(1 + 1/x)**x"),
    ],
)
def test_safe_symbolic_exponents(source, expected):
    result = evaluate_latex_detailed(source)
    assert result["evalStatus"] == "ok"
    assert sympy.simplify(sympy.sympify(result["exact"]) - sympy.sympify(expected)) == 0


@pytest.mark.parametrize(
    ("source", "exact"),
    [
        (r"\frac{d}{dx}(x^3)", "3*x**2"),
        (r"\frac{d}{dx} x^3", "3*x**2"),
        (r"\frac{d}{dx}(\sin x)", "cos(x)"),
        (r"\frac{d^2}{dx^2}(x^3)", "6*x"),
        (r"\frac{\partial}{\partial x}(x^2 y)", "2*x*y"),
        (r"\frac{d}{de}(e^2)", "2*e"),
    ],
)
def test_derivatives_keep_legacy_exact_format(source, exact):
    assert evaluate_latex(source) == {"exact": exact}


def test_e_remains_a_symbol_when_it_is_the_summation_index():
    assert evaluate_latex(r"\sum_{e=1}^{3} e") == {"exact": "6", "numeric": "6"}


@pytest.mark.parametrize(
    ("source", "exact", "numeric"),
    [
        (r"\lim_{x \to 0} \frac{\sin x}{x}", "1", "1"),
        (r"\lim_{x \rightarrow \infty} \frac{1}{x}", "0", "0"),
        (r"\lim_{x \longrightarrow 0} \frac{1 - \cos x}{x^2}", "1/2", "0.5"),
        (r"\lim_{x \to \infty} (1 + \frac{1}{x})^x", "E", "2.718282"),
        (r"\lim_{e \to 0} \frac{\sin e}{e}", "1", "1"),
        (r"\lim_{x \to 0^+} \frac{\sqrt{x^2}}{x}", "1", "1"),
        (r"\lim_{x \to 0^-} \frac{\sqrt{x^2}}{x}", "-1", "-1"),
    ],
)
def test_finite_limits(source, exact, numeric):
    result = evaluate_latex_detailed(source)
    assert result["evalStatus"] == "ok"
    assert result["evalError"] is None
    assert result["exact"] == exact
    assert result["numeric"] == numeric


@pytest.mark.parametrize(
    "source",
    [
        r"\lim_{x \to \infty} \sin x",
        r"\lim_{x \to 0} \frac{\sqrt{x^2}}{x}",
        r"\lim_{x \to 0} \sum_{i=1}^{1000} x^i",
        r"\lim_{x \to 0} \int_0^1 e^{-x^2} dx",
        r"\lim_{x \to 0} \lim_{y \to 0} x+y",
    ],
)
def test_nonnumeric_or_nested_limits_are_unsolvable(source):
    result = evaluate_latex_detailed(source)
    assert result["evalStatus"] == "unsolvable"
    assert result["evalError"]
    assert result["exact"] is result["numeric"] is None


def test_infinite_one_sided_limit_has_structured_result():
    result = evaluate_latex_detailed(r"\lim_{x \to 0^+} \frac{1}{x}")
    if result["evalStatus"] == "ok":
        assert result["exact"] == "oo"
        assert result["latex"] == r"\infty"
        assert result["evalError"] is None
    else:
        assert result["evalStatus"] == "unsolvable"
        assert result["evalError"]
