"""TEACHERKIT-0110: the teacher-resources migration on a disposable LOCAL PostgreSQL.

Set TEST_PG_URL to a local cluster and REQUIRE_PG=1 to require execution. No
hosted database is contacted; each test drops its own database.
"""
import json

import pytest

from services import storage_limits as limits
from tests.test_library_schema import MIGRATIONS, pg  # noqa: F401  (shared local-PG fixture)

NAME = "546_teacher_resources.sql"
UP = (MIGRATIONS / NAME).read_text()
DOWN = (MIGRATIONS / "rollback" / NAME).read_text()
BUCKET = "teacher-resources"
USER = "00000000-0000-0000-0000-0000000000a1"
KIT = "00000000-0000-0000-0000-0000000000b1"
COMPLETE = "'speaking', 5.5, 90, 'Mô tả giả', 'self_written', NULL"


def value(pg, sql):
    return json.loads(pg(sql).stdout.strip() or "null")


def refused(pg, sql, text):
    result = pg(sql, check=False)
    assert result.returncode != 0 and text in result.stderr, (sql, result.stderr)


def kit(values=COMPLETE, published="true", id_=KIT):
    return f"""INSERT INTO public.teacher_resources
        (id, title, skill, target_band, minutes, summary, source_kind, source_note, published)
        VALUES ('{id_}', 'Gói giả', {values}, {published});"""


def test_apply_twice_and_browser_roles_have_no_table_access(pg):  # noqa: F811
    pg(UP)
    pg(UP)
    pg(f"INSERT INTO public.users VALUES ('{USER}');" + kit())
    for role in ("anon", "authenticated"):
        for table in ("teacher_resources", "teacher_resource_files", "teacher_resource_access", "teacher_resource_opens"):
            refused(pg, f"SET ROLE {role}; SELECT count(*) FROM public.{table};", "permission denied")
    # The backend role can use the log's identity column.
    pg(f"""SET ROLE service_role; INSERT INTO public.teacher_resource_opens
           (user_id, resource_id, kind, mode, filename, sha256) VALUES ('{USER}', '{KIT}', 'slides_pdf', 'view', 'a.pdf', 'x');""")


def test_bucket_matches_the_upload_policy_and_is_forced_private(pg):  # noqa: F811
    pg(f"INSERT INTO storage.buckets (id, name, public) VALUES ('{BUCKET}', '{BUCKET}', true);")
    pg(UP)
    row = value(pg, f"SELECT row_to_json(b) FROM storage.buckets b WHERE id = '{BUCKET}';")
    assert row["public"] is False
    assert (row["file_size_limit"], tuple(row["allowed_mime_types"])) == limits.BUCKET_LIMITS[BUCKET]


@pytest.mark.parametrize("role", ["anon", "authenticated"])
def test_a_broad_client_policy_cannot_reach_the_bucket(pg, role):  # noqa: F811
    pg(f"""CREATE POLICY broad ON storage.objects FOR ALL TO anon, authenticated USING (true) WITH CHECK (true);
           INSERT INTO storage.objects (bucket_id, name) VALUES ('{BUCKET}', 'a.pdf'), ('writing-images', 'b.png');""")
    pg(UP)
    seen = "SELECT coalesce(json_agg(bucket_id ORDER BY bucket_id), '[]') FROM storage.objects;"
    assert value(pg, f"SET ROLE {role}; {seen}") == ["writing-images"]
    refused(pg, f"SET ROLE {role}; INSERT INTO storage.objects (bucket_id, name) VALUES ('{BUCKET}', 'x.pdf');",
            "row-level security")
    refused(pg, f"SET ROLE {role}; UPDATE storage.objects SET bucket_id = '{BUCKET}' WHERE bucket_id = 'writing-images';",
            "row-level security")
    pg(f"SET ROLE {role}; DELETE FROM storage.objects;")
    assert value(pg, seen) == [BUCKET]
    assert value(pg, f"SET ROLE service_role; {seen}") == [BUCKET]


def test_a_permissive_policy_naming_the_bucket_aborts(pg):  # noqa: F811
    pg(f"CREATE POLICY leak ON storage.objects FOR SELECT TO anon USING (bucket_id = '{BUCKET}');")
    refused(pg, UP, "permissive storage.objects policy names teacher-resources")
    assert value(pg, "SELECT to_json(to_regclass('public.teacher_resources')::text);") is None


@pytest.mark.parametrize("values", [
    "NULL, 5.5, 90, 'x', 'self_written', NULL",
    "'speaking', NULL, 90, 'x', 'self_written', NULL",
    "'speaking', 5.5, NULL, 'x', 'self_written', NULL",
    "'speaking', 5.5, 90, NULL, 'self_written', NULL",
    "'speaking', 5.5, 90, '  ', 'self_written', NULL",
    "'speaking', 5.5, 90, 'x', NULL, NULL",
    "'speaking', 5.5, 90, 'x', 'permitted', NULL",
    "'speaking', 5.5, 90, 'x', 'page_reference', ' '",
])
def test_an_incomplete_package_can_be_a_draft_but_not_published(pg, values):  # noqa: F811
    pg(UP)
    refused(pg, kit(values), "teacher_resources_published_complete")
    pg(kit(values, published="false"))


def test_band_steps_and_one_grant_per_source(pg):  # noqa: F811
    pg(UP)
    refused(pg, kit("'speaking', 5.3, 90, 'x', 'self_written', NULL"), "teacher_resources_band")
    grant = "INSERT INTO public.teacher_resource_access (user_id, source) VALUES ('%s', '%s');"
    pg(f"INSERT INTO public.users VALUES ('{USER}');" + grant % (USER, "manual") + grant % (USER, "rental"))
    refused(pg, grant % (USER, "manual"), "duplicate key")
    refused(pg, grant % (USER, "instructor"), "teacher_resource_access_source")


def test_deleting_the_account_removes_grants_and_log_but_keeps_the_package(pg):  # noqa: F811
    pg(UP)
    pg(f"""INSERT INTO public.users VALUES ('{USER}'); {kit()}
           INSERT INTO public.teacher_resource_access (user_id, source) VALUES ('{USER}', 'manual');
           INSERT INTO public.teacher_resource_opens (user_id, resource_id, kind, mode, filename, sha256)
           VALUES ('{USER}', '{KIT}', 'slides_pdf', 'view', 'a.pdf', 'x');
           DELETE FROM public.users;""")
    assert value(pg, """SELECT json_build_array((SELECT count(*) FROM public.teacher_resource_access),
        (SELECT count(*) FROM public.teacher_resource_opens), (SELECT count(*) FROM public.teacher_resources));""") == [0, 0, 1]


def test_rollback_refuses_data_or_objects_then_cleans_up_and_can_reapply(pg):  # noqa: F811
    pg(UP)
    pg(kit(published="false"))
    refused(pg, DOWN, "Teacher resource data exists")
    pg(f"DELETE FROM public.teacher_resources; INSERT INTO storage.objects (bucket_id, name) VALUES ('{BUCKET}', 'a.pdf');")
    refused(pg, DOWN, "teacher-resources still has objects")
    pg(f"DELETE FROM storage.objects WHERE bucket_id = '{BUCKET}';")
    pg(DOWN)
    assert value(pg, f"SELECT count(*) FROM storage.buckets WHERE id = '{BUCKET}';") == 0
    pg(UP)
