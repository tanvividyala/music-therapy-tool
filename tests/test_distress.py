"""UT-1: Distress detection (FR-2).

Rule: stress + wellbeing sliders (all 1-10) sum to 21 or more, or any single
response is 9 or more.
"""

from tmr.questionnaire import is_distress


def test_ut1_distress_detection():
    # (a) sum reaches 21 exactly -> distress
    assert is_distress({"stress": 7, "wellbeing": [7, 7]}) is True
    # (b) sum 15 (untouched defaults), nothing at 9 or above -> no distress
    assert is_distress({"stress": 5, "wellbeing": [5, 5]}) is False
    # (c) one wellbeing item at 9 -> distress even though the sum is low
    assert is_distress({"stress": 2, "wellbeing": [1, 9]}) is True


def test_ut1_sum_just_below_threshold_is_not_distress():
    assert is_distress({"stress": 8, "wellbeing": [8, 4]}) is False  # sum 20


def test_ut1_item_threshold_is_inclusive_and_includes_stress():
    assert is_distress({"stress": 9, "wellbeing": [1, 1]}) is True
    assert is_distress({"stress": 8, "wellbeing": [1, 1]}) is False
    assert is_distress({"stress": 1, "wellbeing": [8, 1]}) is False


def test_ut1_does_not_change_its_input():
    answers = {"stress": 10, "wellbeing": [1, 2]}
    before = {"stress": 10, "wellbeing": [1, 2]}
    is_distress(answers)
    assert answers == before


def test_ut1_bad_input_raises_instead_of_reading_as_no_distress():
    # A missing or out-of-range answer must never silently skip the crisis screen.
    import pytest
    from tmr.validate import DataError
    for bad in ({"stress": 11, "wellbeing": [1, 1]}, {"stress": None, "wellbeing": [1, 1]},
                {"wellbeing": [10, 10]}, {"stress": 5, "wellbeing": [5, "10"]}):
        with pytest.raises(DataError):
            is_distress(bad)


def test_ut1_stress_only_and_extreme_values():
    assert is_distress({"stress": 8}) is False         # wellbeing optional
    assert is_distress({"stress": 10, "wellbeing": [10, 10]}) is True
    assert is_distress({"stress": 1, "wellbeing": [1, 1]}) is False
