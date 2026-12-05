"""Questionnaire logic. Covers FR-2 (mood questionnaire with crisis safeguard)."""

from tmr import config
from tmr.validate import validate_answers


def is_distress(answers):
    """Return True if the answers suggest severe distress (show crisis resources).

    answers is a dict with:
        "stress": int from 1 to 10
        "wellbeing": list of ints from 1 (No) to 10 (Yes), one per wellbeing
                     item (optional, defaults to none)

    Rule (from config): the sum of stress and all wellbeing responses is at
    least DISTRESS_SUM_THRESHOLD, or any single response is at least
    DISTRESS_ITEM_THRESHOLD.

    This function only decides yes or no. It does not write to a database
    and does not start building a playlist (see UT-1 postconditions).
    Missing or out-of-range answers raise DataError rather than counting as
    "no distress".
    """
    validate_answers(answers)
    scores = [answers["stress"], *answers.get("wellbeing", [])]
    return sum(scores) >= config.DISTRESS_SUM_THRESHOLD or any(
        s >= config.DISTRESS_ITEM_THRESHOLD for s in scores
    )


def route_points(goal):
    """Return (start, end) mood points for a goal tag, e.g. "Calm".

    Raises KeyError for a goal with no route yet (for example "Hype").
    """
    route = config.ROUTES[goal]
    return route["start"], route["end"]
