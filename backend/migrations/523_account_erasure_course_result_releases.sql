-- COURSETESTRELEASE-0082 (G11-T21 / Mục 752 · D-928, D-982, question #19):
-- Split step 2 migration 3/3 — update fn_account_erase_learner to delete a
-- learner's course_result_releases rows BEFORE class_assignment_items.
--
-- PROVISIONAL NUMBER (523): check backend/migrations/, register.tsv,
-- forward-policy.tsv and all open branches/PRs right before opening the PR.
--
-- Written strictly on top of the 514 body verbatim (NOT 504 or 513), preserving
-- both the anonymous /contact email/name scrub AND ip_hash = NULL.
--
-- No apply on merge: pending_feature account_data_rights, after 500, 504, 390,
-- 513, 514 and 522. Staging first under the advisory lock with SA review and
-- Andy's typed approval; production only at an authorised staging-to-main
-- promotion.
--
-- Rollback (local/CI only): rollback/523_account_erasure_course_result_releases.sql
-- restores the 514 body verbatim; refuses while any deletion request is erasing.

BEGIN;
SET LOCAL lock_timeout = '5s';

-- 0. Preconditions: lock deletion requests and require the 514 body.
DO $pre$
DECLARE
    v_fn regprocedure;
    v_src text;
BEGIN
    IF to_regclass('public.account_deletion_requests') IS NOT NULL THEN
        LOCK TABLE public.account_deletion_requests IN SHARE ROW EXCLUSIVE MODE;
        IF EXISTS (SELECT 1 FROM public.account_deletion_requests WHERE status = 'erasing') THEN
            RAISE EXCEPTION USING ERRCODE = '55000',
                MESSAGE = 'an erasure is running; wait for it to finish before applying 523';
        END IF;
    END IF;
    v_fn := to_regprocedure('public.fn_account_erase_learner(uuid,text,jsonb)');
    IF v_fn IS NULL THEN
        RAISE EXCEPTION 'fn_account_erase_learner_missing: apply 504, 513 and 514 first';
    END IF;
    SELECT p.prosrc INTO v_src FROM pg_proc p WHERE p.oid = v_fn;
    IF position('verified_contact_email' IN v_src) = 0
       OR position('ip_hash = NULL' IN v_src) = 0 THEN
        RAISE EXCEPTION 'fn_account_erase_learner_not_514: apply 514 before 523';
    END IF;
END;
$pre$;

CREATE OR REPLACE FUNCTION public.fn_account_erase_learner(p_request uuid, p_owner text, p_plan jsonb)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    req record;
    uid uuid;
    key_table text;
    key_col text;
    student_ids uuid[];
    login_email text;
    verified_alert_email text;
    verified_contact_email text;
    deleted_alert_ids uuid[];
    item jsonb;
    tbl text;
    col text;
    ids text[];
    sets text[];
    c record;
    keep text[];
    n bigint;
    counts jsonb := '{}'::jsonb;
    skipped jsonb := '[]'::jsonb;
BEGIN
    SELECT * INTO req FROM public.account_deletion_requests WHERE id = p_request FOR UPDATE;
    IF NOT FOUND OR req.status <> 'erasing' OR req.erasing_owner IS DISTINCT FROM p_owner THEN
        RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'account_erasure_not_owner';
    END IF;
    uid := req.user_id;
    -- FR-014 (c): an export worker whose lease is still live may yet upload a
    -- package, and its export row is the only fence against that. Lock the
    -- rows (a renew or complete waits for this transaction) and change nothing
    -- while any lease is live; the job releases and retries after the lease.
    PERFORM 1 FROM public.account_data_exports WHERE user_id = uid FOR UPDATE;
    IF EXISTS (SELECT 1 FROM public.account_data_exports WHERE user_id = uid AND lease_until >= now()) THEN
        RETURN jsonb_build_object('waiting_export', true);
    END IF;
    -- SA-4: check every key column before any change.
    FOR item IN SELECT * FROM jsonb_array_elements(coalesce(p_plan -> 'delete', '[]'::jsonb)) LOOP
        key_table := CASE WHEN item ? 'parent' THEN item ->> 'parent' ELSE item ->> 'table' END;
        key_col := CASE WHEN item ? 'parent' THEN item ->> 'parent_column' ELSE item ->> 'column' END;
        IF NOT coalesce(public.fn_account_erasure_key_ok(key_table, key_col, item ->> 'subject'), false)
           OR (item ? 'parent' AND to_regclass(format('public.%I', item ->> 'table')) IS NOT NULL
               AND NOT EXISTS (
                   SELECT 1 FROM pg_constraint k
                     JOIN pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = k.conkey[1]
                     JOIN pg_attribute pa ON pa.attrelid = k.confrelid AND pa.attnum = k.confkey[1]
                    WHERE k.contype = 'f' AND cardinality(k.conkey) = 1
                      AND k.conrelid = format('public.%I', item ->> 'table')::regclass
                      AND k.confrelid = to_regclass(format('public.%I', item ->> 'parent'))
                      AND a.attname = item ->> 'column' AND pa.attname = 'id')) THEN
            RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = format('account_erasure_bad_key: %s', item);
        END IF;
    END LOOP;
    FOR item IN SELECT * FROM jsonb_array_elements(coalesce(p_plan -> 'scrub', '[]'::jsonb))
                UNION ALL SELECT * FROM jsonb_array_elements(coalesce(p_plan -> 'anonymize', '[]'::jsonb)) LOOP
        IF NOT coalesce(public.fn_account_erasure_key_ok(item ->> 'table', item ->> 'match', item ->> 'subject'), false) THEN
            RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = format('account_erasure_bad_key: %s', item);
        END IF;
    END LOOP;

    -- SA-2: bind the narrow pass to this transaction.
    UPDATE public.account_deletion_requests SET erasing_xact = pg_current_xact_id() WHERE id = p_request;
    PERFORM set_config('aver.account_erasure_user', uid::text, true);
    PERFORM set_config('aver.account_erasure_owner', p_owner, true);
    SELECT coalesce(array_agg(s.id), '{}') INTO student_ids FROM public.students s WHERE s.user_id = uid;
    SELECT u.email INTO login_email FROM public.users u WHERE u.id = uid;

    -- Guest alerts belong to this account only when their email matches the
    -- verified Auth address. A different account's rows always stay intact.
    IF to_regclass('public.course_open_alerts') IS NOT NULL THEN
        SELECT lower(u.email) INTO verified_alert_email
          FROM auth.users u
         WHERE u.id = uid AND u.email_confirmed_at IS NOT NULL AND u.deleted_at IS NULL;

        WITH deleted_alerts AS (
            DELETE FROM public.course_open_alerts a
             WHERE a.user_id = uid
                OR (a.user_id IS NULL AND lower(a.email) = verified_alert_email)
            RETURNING a.id
        )
        SELECT array_agg(id) INTO deleted_alert_ids FROM deleted_alerts;
        counts := counts || jsonb_build_object('course_open_alerts', coalesce(cardinality(deleted_alert_ids), 0));

        -- Enqueue locks the alert row before writing the outbox. A separate
        -- statement sees any mail committed while the DELETE waited for it.
        DELETE FROM public.learner_email_outbox o
         USING unnest(deleted_alert_ids) AS alert(id)
         WHERE o.template = 'course_open_alert' AND o.status = 'pending'
           AND (o.dedupe_key = 'open_alert:' || alert.id::text OR o.payload ->> 'alert_id' = alert.id::text);
        GET DIAGNOSTICS n = ROW_COUNT;
        counts := counts || jsonb_build_object('course_open_alert_pending_mail', n);

        DELETE FROM public.course_open_alert_attempts WHERE rate_key = 'user:' || uid::text;
        GET DIAGNOSTICS n = ROW_COUNT;
        counts := counts || jsonb_build_object('course_open_alert_attempts', n);
    END IF;

    -- Anonymous /contact messages (migration 390) that carry this account's
    -- verified Auth address lose the address and the sender name; the message
    -- text and status stay, because a public form's address does not prove who
    -- wrote a message. ip_hash is cleared too (514), so scrubbed rows cannot be
    -- joined to each other or to other messages from the same network.
    -- Compared as lower(trim(...)). Rows with a user_id are not
    -- touched here: the learner's own rows go with the plan's
    -- contact_messages.user_id delete, and another account's rows stay intact.
    -- No verified address, no change.
    IF to_regclass('public.contact_messages') IS NOT NULL THEN
        SELECT lower(trim(u.email)) INTO verified_contact_email
          FROM auth.users u
         WHERE u.id = uid AND u.email_confirmed_at IS NOT NULL AND u.deleted_at IS NULL;
        n := 0;
        IF coalesce(verified_contact_email, '') <> '' THEN
            UPDATE public.contact_messages m
               SET email = 'erased-' || m.id::text || '@erased.invalid',
                   name = 'Đã ẩn danh',
                   ip_hash = NULL
             WHERE m.user_id IS NULL AND lower(trim(m.email)) = verified_contact_email;
            GET DIAGNOSTICS n = ROW_COUNT;
        END IF;
        counts := counts || jsonb_build_object('contact_messages.email_scrubbed', n);
    END IF;

    -- Course test release rows (migration 522, provisional) hold ON DELETE
    -- RESTRICT on student_id and item_id, and their append-only trigger allows
    -- DELETE only through fn_account_erasure_row_allowed for the erased learner.
    -- Delete them BEFORE the plan's class_assignment_items delete regardless of
    -- plan ordering.
    IF to_regclass('public.course_result_releases') IS NOT NULL THEN
        DELETE FROM public.course_result_releases r
         WHERE r.student_id = ANY(student_ids);
        GET DIAGNOSTICS n = ROW_COUNT;
        counts := counts || jsonb_build_object('course_result_releases.student_id', n);
    END IF;

    -- Deletes, in the plan's order (rows whose foreign keys do not cascade
    -- first). subject 'student' → students.id of the learner, else user id.
    FOR item IN SELECT * FROM jsonb_array_elements(coalesce(p_plan -> 'delete', '[]'::jsonb)) LOOP
        tbl := item ->> 'table';
        col := item ->> 'column';
        IF to_regclass(format('public.%I', tbl)) IS NULL THEN
            skipped := skipped || jsonb_build_object('table', tbl, 'reason', 'table_not_present');
            CONTINUE;
        END IF;
        ids := CASE WHEN item ->> 'subject' = 'student' THEN student_ids::text[] ELSE ARRAY[uid::text] END;
        IF item ? 'parent' THEN
            EXECUTE format('DELETE FROM public.%I WHERE %I IN (SELECT id FROM public.%I WHERE %I::text = ANY($1))',
                           tbl, col, item ->> 'parent', item ->> 'parent_column') USING ids;
        ELSE
            EXECUTE format('DELETE FROM public.%I WHERE %I::text = ANY($1)', tbl, col) USING ids;
        END IF;
        GET DIAGNOSTICS n = ROW_COUNT;
        counts := counts || jsonb_build_object(tbl || '.' || col, coalesce((counts ->> (tbl || '.' || col))::bigint, 0) + n);
    END LOOP;

    -- Free-text columns of kept rows → NULL (learner_note, student_name).
    FOR item IN SELECT * FROM jsonb_array_elements(coalesce(p_plan -> 'scrub', '[]'::jsonb)) LOOP
        tbl := item ->> 'table';
        IF to_regclass(format('public.%I', tbl)) IS NULL THEN
            skipped := skipped || jsonb_build_object('table', tbl, 'reason', 'table_not_present');
            CONTINUE;
        END IF;
        ids := CASE WHEN item ->> 'subject' = 'student' THEN student_ids::text[] ELSE ARRAY[uid::text] END;
        EXECUTE format('UPDATE public.%I SET %I = NULL WHERE %I::text = ANY($1) AND %I IS NOT NULL',
                       tbl, item ->> 'column', item ->> 'match', item ->> 'column') USING ids;
        GET DIAGNOSTICS n = ROW_COUNT;
        counts := counts || jsonb_build_object('scrub:' || tbl || '.' || (item ->> 'column'), n);
    END LOOP;

    -- JSON keys holding the learner's email in kept logs.
    FOR item IN SELECT * FROM jsonb_array_elements(coalesce(p_plan -> 'json_keys', '[]'::jsonb)) LOOP
        tbl := item ->> 'table';
        IF login_email IS NULL OR to_regclass(format('public.%I', tbl)) IS NULL THEN
            CONTINUE;
        END IF;
        EXECUTE format('UPDATE public.%I SET %I = %I - $1 WHERE lower(%I ->> $1) = lower($2)',
                       tbl, item ->> 'column', item ->> 'column', item ->> 'column')
            USING item ->> 'key', login_email;
        GET DIAGNOSTICS n = ROW_COUNT;
        counts := counts || jsonb_build_object('json:' || tbl || '.' || (item ->> 'column') || '.' || (item ->> 'key'), n);
    END LOOP;

    -- Anonymise (users, students): every column not kept becomes its
    -- tombstone, else NULL when nullable, else its default.
    FOR item IN SELECT * FROM jsonb_array_elements(coalesce(p_plan -> 'anonymize', '[]'::jsonb)) LOOP
        tbl := item ->> 'table';
        IF to_regclass(format('public.%I', tbl)) IS NULL THEN
            CONTINUE;
        END IF;
        keep := ARRAY(SELECT jsonb_array_elements_text(coalesce(item -> 'keep', '[]'::jsonb)));
        sets := '{}';
        FOR c IN
            SELECT a.attname, a.attnotnull, (d.adbin IS NOT NULL) AS has_default
              FROM pg_attribute a
              LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
             WHERE a.attrelid = format('public.%I', tbl)::regclass AND a.attnum > 0
               AND NOT a.attisdropped AND a.attgenerated = '' AND a.attidentity = ''
             ORDER BY a.attnum
        LOOP
            CONTINUE WHEN c.attname = ANY(keep);
            IF item -> 'tombstones' ? c.attname THEN
                sets := sets || format('%I = %L', c.attname,
                                       replace(item -> 'tombstones' ->> c.attname, '{uid}', uid::text));
            ELSIF item -> 'values' ? c.attname THEN
                sets := sets || format('%I = %L', c.attname, item -> 'values' ->> c.attname);
            ELSIF NOT c.attnotnull THEN
                sets := sets || format('%I = NULL', c.attname);
            ELSIF c.has_default THEN
                sets := sets || format('%I = DEFAULT', c.attname);
            ELSE
                skipped := skipped || jsonb_build_object('table', tbl, 'column', c.attname, 'reason', 'not_null_without_default');
            END IF;
        END LOOP;
        IF cardinality(sets) > 0 THEN
            ids := CASE WHEN item ->> 'subject' = 'student' THEN student_ids::text[] ELSE ARRAY[uid::text] END;
            EXECUTE format('UPDATE public.%I SET %s WHERE %I::text = ANY($1)',
                           tbl, array_to_string(sets, ', '), item ->> 'match') USING ids;
            GET DIAGNOSTICS n = ROW_COUNT;
            counts := counts || jsonb_build_object('anonymize:' || tbl, n);
        END IF;
    END LOOP;

    -- FR-007: assignments only lose is_active; redemption fields never change.
    UPDATE public.user_code_assignments SET is_active = false, revoked_at = coalesce(revoked_at, now())
     WHERE user_id = uid AND is_active;
    GET DIAGNOSTICS n = ROW_COUNT;
    counts := counts || jsonb_build_object('user_code_assignments.is_active', n);
    DELETE FROM public.account_data_exports WHERE user_id = uid;
    GET DIAGNOSTICS n = ROW_COUNT;
    counts := counts || jsonb_build_object('account_data_exports.user_id', n);

    UPDATE public.account_deletion_requests SET step_done = 'database'
     WHERE id = p_request AND erasing_owner = p_owner;
    RETURN jsonb_build_object('counts', counts, 'skipped', skipped);
END;
$$;

REVOKE ALL ON FUNCTION public.fn_account_erase_learner(uuid, text, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_account_erase_learner(uuid, text, jsonb) TO service_role;

-- Postcheck (fails transaction on privilege or definition drift).
DO $post$
DECLARE
    v_fn regprocedure := 'public.fn_account_erase_learner(uuid,text,jsonb)'::regprocedure;
    v_src text;
BEGIN
    IF has_function_privilege('anon', v_fn, 'EXECUTE')
       OR has_function_privilege('authenticated', v_fn, 'EXECUTE')
       OR NOT has_function_privilege('service_role', v_fn, 'EXECUTE') THEN
        RAISE EXCEPTION 'function_privilege_wrong: fn_account_erase_learner';
    END IF;
    SELECT p.prosrc INTO v_src FROM pg_proc p WHERE p.oid = v_fn;
    IF NOT (SELECT p.prosecdef FROM pg_proc p WHERE p.oid = v_fn)
       OR position('verified_contact_email' IN v_src) = 0
       OR position('ip_hash = NULL' IN v_src) = 0
       OR position('course_result_releases' IN v_src) = 0
       OR (SELECT p.proconfig FROM pg_proc p WHERE p.oid = v_fn) IS DISTINCT FROM ARRAY['search_path=public, pg_temp'] THEN
        RAISE EXCEPTION 'definition_wrong: fn_account_erase_learner';
    END IF;
END;
$post$;

COMMIT;
