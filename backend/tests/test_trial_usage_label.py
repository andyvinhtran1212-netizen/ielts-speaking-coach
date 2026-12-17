"""0047 SA N25: inside a trial request no usage row carries a class feature."""
from services import ai_usage_logger as L


def _row(feature):
    return L._row(user_id="u", session_id=None, service="claude", model="m",
                  cost_usd_est=0.01, pricing_version="v", feature=feature)


def test_outside_trial_features_are_untouched():
    assert _row("speaking_grading")["feature"] == "speaking_grading"


def test_inside_trial_class_features_become_trial_unlabeled():
    token = L.trial_request.set(True)
    try:
        assert _row("speaking_grading")["feature"] == "trial_unlabeled"
        assert _row(None)["feature"] == "trial_unlabeled"
        assert _row("trial_speaking_grading")["feature"] == "trial_speaking_grading"
        assert _row("speaking_grading")["usage_event_id"].startswith("trial_unlabeled:")
    finally:
        L.trial_request.reset(token)
    assert _row("speaking_grading")["feature"] == "speaking_grading"
