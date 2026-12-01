-- Keep the sealed executor receipt aligned with partition retention.

BEGIN;

CREATE OR REPLACE FUNCTION public.archive_old_partitions()
RETURNS TABLE (
    table_name TEXT,
    partition_name TEXT,
    row_count BIGINT,
    detached BOOLEAN,
    archived_to TEXT
)
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_conf RECORD;
    v_cutoff TIMESTAMPTZ;
    v_policy TEXT;
    v_parent_oid OID;
    v_parent_name TEXT;
    r_part RECORD;
    v_row_count BIGINT;
    v_archived_to TEXT;
    v_part_end TIMESTAMPTZ;
    v_part_end_raw TEXT;
    v_action TEXT;
    v_outcome TEXT;
    v_err TEXT;
    v_receipt JSONB;
    v_digest TEXT;
    v_detached_oids OID[] := ARRAY[]::OID[];
BEGIN
    IF (SELECT relowner FROM pg_class WHERE oid = 'public.marketplace_review_readback_state_v1'::regclass)
        IS DISTINCT FROM current_user::regrole::oid THEN
        RAISE EXCEPTION 'Partition archive requires the existing receipt owner' USING ERRCODE = '42501';
    END IF;
    -- Use the same lock and seal protocol as receipt-guarded migrations.
    LOCK TABLE public.marketplace_review_readback_state_v1 IN EXCLUSIVE MODE;
    SELECT jsonb_object_agg(key, value ORDER BY key) INTO v_receipt
    FROM public.marketplace_review_readback_state_v1;
    v_digest := encode(sha256(convert_to(v_receipt::text, 'UTF8')), 'hex');
    IF v_digest IS NULL
        OR obj_description('public.marketplace_review_readback_state_v1'::regclass, 'pg_class')
            IS DISTINCT FROM 'marketplace_review_readback_state_v1:sha256:' || v_digest
        OR jsonb_typeof(v_receipt->'plan_before') IS DISTINCT FROM 'array'
        OR jsonb_typeof(v_receipt->'plan_after') IS DISTINCT FROM 'array' THEN
        RAISE EXCEPTION 'Marketplace predecessor receipt integrity mismatch';
    END IF;

    -- Iterate configured RANGE and HASH+RANGE tables with retention
    FOR v_conf IN
        SELECT
            pc.table_name,
            pc.partition_strategy,
            pc.retention_months,
            COALESCE(pc.config->>'retention_policy','archive') AS retention_policy
        FROM public.partitioning_config pc
        WHERE pc.partition_strategy IN ('RANGE','HASH+RANGE')
          AND pc.retention_months IS NOT NULL
        ORDER BY pc.table_name
    LOOP
        v_cutoff := now() - (v_conf.retention_months || ' months')::interval;
        v_policy := v_conf.retention_policy;

        -- Identify parent(s)
        IF v_conf.partition_strategy = 'HASH+RANGE' THEN
            -- Each HASH partition under the base table can own RANGE children
            FOR v_parent_oid, v_parent_name IN
                SELECT c.oid, c.relname
                FROM pg_class c
                JOIN pg_inherits i ON i.inhrelid = c.oid
                WHERE i.inhparent = to_regclass(format('public.%I', v_conf.table_name))
                  AND c.relnamespace = 'public'::regnamespace
            LOOP
                -- Process all RANGE children of this hash parent
                FOR r_part IN
                    SELECT c.relname AS part_name,
                           c.oid AS part_oid,
                           pg_get_expr(c.relpartbound, c.oid) AS part_expr
                    FROM pg_class c
                    JOIN pg_inherits i ON i.inhrelid = c.oid
                    WHERE i.inhparent = v_parent_oid
                      AND c.relnamespace = 'public'::regnamespace
                      AND c.relkind = 'r'
                LOOP
                    -- Parse TO(...) bound as partition end
                    v_part_end := NULL;
                    v_part_end_raw := NULL;
                    BEGIN
                        SELECT regexp_replace((regexp_matches(r_part.part_expr, 'TO \(([^\)]+)\)'))[1], '^''|''$', '', 'g')
                          INTO v_part_end_raw;
                        IF v_part_end_raw IS NOT NULL THEN
                            v_part_end := v_part_end_raw::timestamptz;
                        END IF;
                    EXCEPTION WHEN OTHERS THEN
                        v_part_end := NULL;
                    END;

                    -- Skip partitions without parsable bounds or within retention window
                    IF v_part_end IS NULL OR v_part_end >= v_cutoff THEN
                        CONTINUE;
                    END IF;

                    -- Row count (pre-detach)
                    EXECUTE format('SELECT COUNT(*) FROM public.%I', r_part.part_name) INTO v_row_count;

                    v_action := NULL; v_outcome := 'success'; v_err := NULL; v_archived_to := NULL;
                    BEGIN
                        IF v_policy = 'archive' THEN
                            EXECUTE format('ALTER TABLE public.%I DETACH PARTITION public.%I',
                                           v_parent_name, r_part.part_name);
                            EXECUTE format('ALTER TABLE public.%I SET SCHEMA archive', r_part.part_name);
                            v_archived_to := 'archive.' || r_part.part_name;
                            v_action := 'archive';
                        ELSIF v_policy = 'delete' THEN
                            EXECUTE format('ALTER TABLE public.%I DETACH PARTITION public.%I',
                                           v_parent_name, r_part.part_name);
                            EXECUTE format('DROP TABLE IF EXISTS public.%I', r_part.part_name);
                            v_archived_to := 'deleted';
                            v_action := 'delete';
                        ELSE
                            v_action := 'skip';
                        END IF;
                    EXCEPTION WHEN OTHERS THEN
                        v_outcome := 'error';
                        v_err := SQLERRM;
                    END;

                    IF v_action IN ('archive','delete') AND v_outcome = 'success' THEN
                        v_detached_oids := array_append(v_detached_oids, r_part.part_oid);
                    END IF;

                    -- Audit
                    INSERT INTO public.archiving_history (
                        table_name, partition_name, parent_name, action, retention_months,
                        policy, partition_end, row_count, outcome, error
                    ) VALUES (
                        v_conf.table_name, r_part.part_name, v_parent_name, COALESCE(v_action,'skip'),
                        v_conf.retention_months, v_policy, v_part_end, v_row_count, v_outcome, v_err
                    );

                    -- Return only processed rows (archive/delete attempted)
                    IF v_action IN ('archive','delete') THEN
                        table_name := v_conf.table_name;
                        partition_name := r_part.part_name;
                        row_count := v_row_count;
                        detached := (v_outcome = 'success');
                        archived_to := v_archived_to;
                        RETURN NEXT;
                    END IF;
                END LOOP;
            END LOOP;
        ELSE
            -- RANGE-only: direct children of the base table
            SELECT to_regclass(format('public.%I', v_conf.table_name)) INTO v_parent_oid;
            IF v_parent_oid IS NULL THEN
                CONTINUE;
            END IF;
            SELECT v_conf.table_name INTO v_parent_name;

            FOR r_part IN
                SELECT c.relname AS part_name,
                       c.oid AS part_oid,
                       pg_get_expr(c.relpartbound, c.oid) AS part_expr
                FROM pg_class c
                JOIN pg_inherits i ON i.inhrelid = c.oid
                WHERE i.inhparent = v_parent_oid
                  AND c.relnamespace = 'public'::regnamespace
                  AND c.relkind = 'r'
            LOOP
                v_part_end := NULL; v_part_end_raw := NULL;
                BEGIN
                    SELECT regexp_replace((regexp_matches(r_part.part_expr, 'TO \(([^\)]+)\)'))[1], '^''|''$', '', 'g')
                      INTO v_part_end_raw;
                    IF v_part_end_raw IS NOT NULL THEN
                        v_part_end := v_part_end_raw::timestamptz;
                    END IF;
                EXCEPTION WHEN OTHERS THEN
                    v_part_end := NULL;
                END;

                IF v_part_end IS NULL OR v_part_end >= v_cutoff THEN
                    CONTINUE;
                END IF;

                EXECUTE format('SELECT COUNT(*) FROM public.%I', r_part.part_name) INTO v_row_count;

                v_action := NULL; v_outcome := 'success'; v_err := NULL; v_archived_to := NULL;
                BEGIN
                    IF v_policy = 'archive' THEN
                        EXECUTE format('ALTER TABLE public.%I DETACH PARTITION public.%I',
                                       v_parent_name, r_part.part_name);
                        EXECUTE format('ALTER TABLE public.%I SET SCHEMA archive', r_part.part_name);
                        v_archived_to := 'archive.' || r_part.part_name;
                        v_action := 'archive';
                    ELSIF v_policy = 'delete' THEN
                        EXECUTE format('ALTER TABLE public.%I DETACH PARTITION public.%I',
                                       v_parent_name, r_part.part_name);
                        EXECUTE format('DROP TABLE IF EXISTS public.%I', r_part.part_name);
                        v_archived_to := 'deleted';
                        v_action := 'delete';
                    ELSE
                        v_action := 'skip';
                    END IF;
                EXCEPTION WHEN OTHERS THEN
                    v_outcome := 'error';
                    v_err := SQLERRM;
                END;

                IF v_action IN ('archive','delete') AND v_outcome = 'success' THEN
                    v_detached_oids := array_append(v_detached_oids, r_part.part_oid);
                END IF;

                INSERT INTO public.archiving_history (
                    table_name, partition_name, parent_name, action, retention_months,
                    policy, partition_end, row_count, outcome, error
                ) VALUES (
                    v_conf.table_name, r_part.part_name, v_parent_name, COALESCE(v_action,'skip'),
                    v_conf.retention_months, v_policy, v_part_end, v_row_count, v_outcome, v_err
                );

                IF v_action IN ('archive','delete') THEN
                    table_name := v_conf.table_name;
                    partition_name := r_part.part_name;
                    row_count := v_row_count;
                    detached := (v_outcome = 'success');
                    archived_to := v_archived_to;
                    RETURN NEXT;
                END IF;
            END LOOP;
        END IF;
    END LOOP;

    IF cardinality(v_detached_oids) > 0 THEN
        WITH plans AS (
            SELECT state.key, COALESCE((
                SELECT jsonb_agg(entry ORDER BY position)
                FROM jsonb_array_elements(state.value) WITH ORDINALITY AS plan(entry, position)
                WHERE NOT COALESCE(entry->>'object_kind' = 'relation'
                    AND (entry->>'object_id')::oid = ANY (v_detached_oids), false)
            ), '[]'::jsonb) AS value
            FROM public.marketplace_review_readback_state_v1 AS state
            WHERE state.key IN ('plan_before', 'plan_after')
        )
        UPDATE public.marketplace_review_readback_state_v1 AS state
        SET value = plans.value
        FROM plans
        WHERE state.key = plans.key AND state.value IS DISTINCT FROM plans.value;

        IF FOUND THEN
            SELECT encode(sha256(convert_to(jsonb_object_agg(key, value ORDER BY key)::text, 'UTF8')), 'hex')
              INTO v_digest FROM public.marketplace_review_readback_state_v1;
            EXECUTE format('COMMENT ON TABLE public.marketplace_review_readback_state_v1 IS %L',
                'marketplace_review_readback_state_v1:sha256:' || v_digest);
        END IF;
    END IF;

    RETURN;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.archive_old_partitions() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.archive_old_partitions() TO postgres;

COMMENT ON FUNCTION public.archive_old_partitions() IS
    'Detach and archive/delete old RANGE partitions per partitioning_config.retention_months and config.retention_policy. Audits to archiving_history and re-seals the executor receipt for detached relations.';

COMMIT;
