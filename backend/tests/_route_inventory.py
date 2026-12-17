"""Flat route enumeration for tests (FastAPI >= 0.137).

Since 0.137 ``app.routes`` / ``router.routes`` hold ``_IncludedRouter`` tree
nodes for every ``include_router`` call instead of a flat list of
``APIRoute`` objects (release notes: "``router.routes`` should be considered
an internal implementation detail"). ``fastapi.routing.iter_route_contexts``
is the supported flattening: each context exposes the effective ``path``,
``methods``, ``endpoint``, ``name`` and the ``dependant`` that includes the
dependencies added by ``include_router(dependencies=...)``.

Contexts are not ``APIRoute`` instances, so use ``is_api_route`` instead of
``isinstance(route, APIRoute)``.
"""
from fastapi.routing import iter_route_contexts


def iter_app_routes(app_or_router):
    """Yield one effective route per registered path operation/mount."""
    yield from iter_route_contexts(app_or_router.routes)


def is_api_route(route) -> bool:
    """True for path operations (what ``isinstance(r, APIRoute)`` used to select)."""
    return hasattr(route, "dependant")
