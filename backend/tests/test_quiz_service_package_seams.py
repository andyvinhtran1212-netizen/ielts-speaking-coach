"""BACKENDSPLIT-0076 T010: services.quiz_service stays one patchable surface after the split.

Object and behaviour checks only (TESTPOLICY-0057): the package re-exports every
submodule name as the same object, a patch on the package reaches every
submodule that binds the name and is undone there, every global a function
loads resolves, and the bank-content cache and the logger are single shared
objects. Extended by each split PR through ``services.quiz_service._SUBMODULES``.
"""
import builtins
import dis
import inspect
import logging
import types
from unittest import mock

import pytest

import database
from services import quiz_service as qs

MODULES = (qs, *qs._SUBMODULES)


def _shared_names():
    return [(name, sub) for sub in qs._SUBMODULES for name in vars(sub)
            if not name.startswith("__") and name != "annotations"]


def test_every_submodule_name_is_reexported_as_the_same_object():
    assert qs._SUBMODULES and qs._common in qs._SUBMODULES
    missing = [(sub.__name__, name) for name, sub in _shared_names()
               if name not in vars(qs) or vars(qs)[name] is not vars(sub)[name]]
    assert not missing


def test_package_patch_reaches_each_submodule_and_is_undone():
    for name, sub in _shared_names():
        original = vars(sub)[name]
        sentinel = object()
        with pytest.MonkeyPatch.context() as mp:
            mp.setattr(qs, name, sentinel)
            assert vars(sub)[name] is sentinel, (sub.__name__, name)
            assert getattr(qs, name) is sentinel
        assert vars(sub)[name] is original, (sub.__name__, name)
        assert vars(qs)[name] is original


def test_string_target_and_nested_mock_patch_reach_moved_code():
    original = qs._common._content_version
    with mock.patch("services.quiz_service._content_version") as a:
        assert qs._common._content_version is a
        with mock.patch.object(qs, "_content_version") as b:
            assert qs._common._content_version is b
        assert qs._common._content_version is a
    assert qs._common._content_version is original


def test_bank_content_cache_is_one_object_defined_in_common():
    assert qs._bank_content_cache is qs._common._bank_content_cache
    assert qs._word_cards_cache is qs._common._word_cards_cache
    # The per-test `.clear()` in conftest reaches the object the moved code reads.
    assert [n for n, v in vars(qs).items()
            if v is qs._bank_content_cache and not n.startswith("__")] == ["_bank_content_cache"]


class _FakeQuery:
    def __init__(self, calls, table):
        self.calls, self.table = calls, table

    def __getattr__(self, method):
        def step(*args, **kwargs):
            self.calls.append((self.table, method, args))
            return self
        return step

    def execute(self):
        self.calls.append((self.table, "execute", ()))
        return types.SimpleNamespace(data=[{"id": "q1", "type": "mcq"}, {"id": "q2", "type": "writing"}])


def test_patched_database_reaches_a_helper_defined_in_common():
    calls = []
    fake = types.SimpleNamespace(table=lambda name: _FakeQuery(calls, name))
    with pytest.MonkeyPatch.context() as mp:
        mp.setattr(qs, "supabase_admin", fake)
        rows, has_writing = qs._bank_questions_for_play("bank-seam", ("v1",))
    assert [r["id"] for r in rows] == ["q1", "q2"] and has_writing is True
    assert ("quiz_questions", "execute", ()) in calls
    assert qs._common.supabase_admin is database.supabase_admin
    # a second read with the same version is served by the shared cache, not the DB
    calls.clear()
    with pytest.MonkeyPatch.context() as mp:
        mp.setattr(qs, "supabase_admin", types.SimpleNamespace(table=lambda name: _FakeQuery(calls, name)))
        again, _ = qs._bank_questions_for_play("bank-seam", ("v1",))
    assert [r["id"] for r in again] == ["q1", "q2"]
    assert not calls


def test_helper_left_in_the_package_reads_the_cache_and_database_defined_in_common():
    calls = []
    with pytest.MonkeyPatch.context() as mp:
        mp.setattr(qs, "supabase_admin", types.SimpleNamespace(table=lambda name: _FakeQuery(calls, name)))
        assert qs._bank_has_writing_for_play("bank-seam-pkg", ("v2",)) is True
    assert ("quiz_questions", "execute", ()) in calls
    entry_count = len(qs._bank_content_cache._entries)
    calls.clear()
    # the second answer comes from the shared cache: no new database call
    assert qs._bank_has_writing_for_play("bank-seam-pkg", ("v2",)) is True
    assert not calls
    assert len(qs._bank_content_cache._entries) == entry_count


def test_patching_a_name_missing_from_the_package_is_refused():
    fake = types.ModuleType("services.quiz_service._fake_split")
    fake._only_in_submodule = object()
    with pytest.MonkeyPatch.context() as mp:
        mp.setattr(qs, "_SUBMODULES", (*qs._SUBMODULES, fake))
        with pytest.raises(AttributeError, match="not re-exported"):
            setattr(qs, "_only_in_submodule", object())
        assert "_only_in_submodule" not in vars(qs)
    assert fake._only_in_submodule is not None


def test_raising_false_patch_of_an_unknown_name_touches_no_submodule():
    with pytest.MonkeyPatch.context() as mp:
        mp.setattr(qs, "_no_such_quiz_name", object(), raising=False)
    assert "_no_such_quiz_name" not in vars(qs)
    assert all("_no_such_quiz_name" not in vars(sub) for sub in qs._SUBMODULES)


def test_deleting_a_name_a_submodule_binds_is_refused():
    with pytest.raises(TypeError):
        delattr(qs, "_content_version")
    assert qs._content_version is qs._common._content_version


def _code_objects(code):
    yield code
    for const in code.co_consts:
        if isinstance(const, types.CodeType):
            yield from _code_objects(const)


def _own_functions(module):
    seen = set()
    for value in vars(module).values():
        candidates = [value]
        if isinstance(value, type) and value.__module__ == module.__name__:
            candidates = [inspect.unwrap(v.__func__ if isinstance(v, (classmethod, staticmethod)) else v)
                          for v in vars(value).values()]
        for fn in candidates:
            fn = inspect.unwrap(fn) if callable(fn) else fn
            if isinstance(fn, types.FunctionType) and fn.__module__ == module.__name__ and id(fn) not in seen:
                seen.add(id(fn))
                yield fn


@pytest.mark.parametrize("module", MODULES, ids=lambda m: m.__name__)
def test_every_loaded_global_resolves(module):
    # FR-007: a name defined in a later block and used by an earlier one
    # would only fail at run time (NameError); catch it at import.
    unresolved = set()
    for fn in _own_functions(module):
        for code in _code_objects(fn.__code__):
            for ins in dis.get_instructions(code):
                if ins.opname == "LOAD_GLOBAL" and ins.argval not in fn.__globals__ \
                        and not hasattr(builtins, ins.argval):
                    unresolved.add(f"{fn.__qualname__}: {ins.argval}")
    assert not unresolved, sorted(unresolved)


def test_logger_is_one_shared_object_with_the_pre_split_name():
    assert qs.logger is qs._common.logger
    assert qs.logger.name == "services.quiz_service"
    assert qs.logger is logging.getLogger("services.quiz_service")
    for sub in qs._SUBMODULES:
        assert getattr(sub, "logger", qs.logger) is qs.logger, sub.__name__
