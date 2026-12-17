"""Entry points use the same read-only schema gate as the editorial tools."""
import sys
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock, patch

sys.path.insert(0, str(Path(__file__).parent.parent))

from fastapi import HTTPException
from fastapi.testclient import TestClient
import pytest

import main
import routers.admin as admin_module
import routers.admin_commerce as commerce_module
import routers.auth as auth_module
from config import settings
from services import activation_gate, curated_readiness
from tests.test_staff_guard import (
    TOKENS,
    VERIFIED,
    _AuthClient,
    _DB,
    aal1_claims,
    accept,
)


@pytest.mark.parametrize('ready', [False, True])
def test_availability_matches_schema_gate(ready, monkeypatch):
    from main import app
    error_logs: list[dict] = []
    monkeypatch.setattr(main, '_insert_error_log_safely', error_logs.append)
    with patch('routers.vocab_units.require_admin', new=AsyncMock(return_value={'id': 'admin'})), \
         patch.object(curated_readiness, 'schema_available', return_value=ready):
        response = TestClient(app).get('/admin/vocabulary/curated-availability')
    assert response.status_code == 200
    assert response.json() == {'available': ready}
    assert error_logs == []


def test_availability_absent_migrations_returns_200_without_error_logs(monkeypatch):
    from main import app
    curated_readiness.clear_cache()
    error_logs: list[dict] = []
    monkeypatch.setattr(main, '_insert_error_log_safely', error_logs.append)
    db = MagicMock()
    db.table.return_value.select.return_value.in_.return_value.execute.return_value.data = []
    monkeypatch.setattr(curated_readiness, 'supabase_admin', db)
    try:
        with patch('routers.vocab_units.require_admin', new=AsyncMock(return_value={'id': 'admin'})):
            response = TestClient(app).get('/admin/vocabulary/curated-availability')
    finally:
        curated_readiness.clear_cache()
    assert response.status_code == 200
    assert response.json() == {'available': False}
    assert error_logs == []


def test_availability_returns_503_on_schema_lookup_error(monkeypatch):
    from main import app
    curated_readiness.clear_cache()
    db = MagicMock()
    db.table.return_value.select.return_value.in_.return_value.execute.side_effect = RuntimeError('db down')
    monkeypatch.setattr(curated_readiness, 'supabase_admin', db)
    try:
        with patch('routers.vocab_units.require_admin', new=AsyncMock(return_value={'id': 'admin'})):
            response = TestClient(app).get('/admin/vocabulary/curated-availability')
    finally:
        curated_readiness.clear_cache()
    assert response.status_code == 503
    assert response.json()['detail']['error_code'] == 'feature_unavailable'


def test_availability_requires_auth_before_schema():
    from main import app
    with patch.object(curated_readiness, 'schema_available') as schema:
        assert TestClient(app).get('/admin/vocabulary/curated-availability').status_code == 401
    schema.assert_not_called()


def test_availability_checks_admin_before_schema():
    from main import app
    with patch('routers.vocab_units.require_admin', new=AsyncMock(side_effect=HTTPException(403, 'denied'))), \
         patch.object(curated_readiness, 'schema_available') as schema:
        assert TestClient(app).get('/admin/vocabulary/curated-availability').status_code == 403
    schema.assert_not_called()


def test_availability_refuses_aal1_admin_before_schema(monkeypatch):
    from main import app
    TOKENS.clear()
    db = _DB()
    for module in (admin_module, activation_gate, commerce_module):
        monkeypatch.setattr(module, 'supabase_admin', db)
    monkeypatch.setattr(auth_module, '_get_auth_http_client', lambda: _AuthClient([]))
    monkeypatch.setattr(settings, 'ADMIN_AAL2_ENFORCE', True)
    token = accept('admin-active', aal1_claims('admin-active'), factors=VERIFIED)
    try:
        with patch.object(curated_readiness, 'schema_available') as schema:
            response = TestClient(app).get(
                '/admin/vocabulary/curated-availability',
                headers={'Authorization': f'Bearer {token}'},
            )
    finally:
        TOKENS.clear()
    assert response.status_code == 403
    assert response.json()['detail']['code'] == 'mfa_required'
    schema.assert_not_called()
