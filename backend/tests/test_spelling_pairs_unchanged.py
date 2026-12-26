"""DICT-VARIANT-LABEL-1 (#171): ensure Listening test _SPELLING_PAIRS stays untouched."""

from services.listening_test_grader import _SPELLING_PAIRS


def test_spelling_pairs_unchanged():
    assert _SPELLING_PAIRS == [
        ("colour", "color"),
        ("colours", "colors"),
        ("favourite", "favorite"),
        ("favour", "favor"),
        ("centre", "center"),
        ("theatre", "theater"),
        ("metre", "meter"),
        ("travelling", "traveling"),
        ("recognise", "recognize"),
        ("organise", "organize"),
        ("organisation", "organization"),
        ("realise", "realize"),
        ("analyse", "analyze"),
        ("practise", "practice"),
        ("defence", "defense"),
        ("licence", "license"),
        ("grey", "gray"),
        ("aluminium", "aluminum"),
    ]
