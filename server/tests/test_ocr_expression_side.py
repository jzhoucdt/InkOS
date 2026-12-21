"""Dependency-free checks for selecting a computable equality segment."""

from sidecar.ocr_worker import _expression_side


def test_trailing_equals_selects_the_last_nonempty_segment():
    assert _expression_side(r"a = 2 + 3 =") == "2 + 3"


def test_two_segment_assignment_selects_the_right_hand_expression():
    assert _expression_side(r"v_0 = 2 + 3 \times 4") == r"2 + 3 \times 4"


def test_compound_equality_result_keeps_the_expression_before_the_bare_value():
    assert _expression_side(r"\lambda = 1 + 1 = 2") == "1 + 1"


def test_comparison_operator_is_not_split_as_assignment():
    assert _expression_side("x <= 5") == "x <= 5"


def test_nested_equals_do_not_split_the_outer_expression():
    assert _expression_side(r"\frac{a=b}{2}") == r"\frac{a=b}{2}"
