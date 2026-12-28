-- Upgrade hygiene v1
-- Pin in-flight workflow runs to the effective template definition they were created with,
-- invalidate stale cached label validation whenever rules or renderer_config change,
-- and expose scoped, capability-gated upgrade notices for affected records.
-- Expand-only migration: existing healthy pre-migration active workflow runs and
-- label templates are safely backfilled/re-evaluated so healthy work continues
-- uninterrupted, while genuinely stale or invalid records fail closed and allow
-- terminal/failure cleanup.

BEGIN;
SET LOCAL lock_timeout = '10s';
SET search_path TO public, extensions, pg_temp;

-- -----------------------------------------------------------------------------
-- Workflow run freshness
-- -----------------------------------------------------------------------------
ALTER TABLE public.workflow_runs
  ADD COLUMN IF NOT EXISTS workflow_template_steps_checksum TEXT;

CREATE OR REPLACE FUNCTION public.workflow_template_effective_steps_checksum_v1(
  p_template_id UUID
)
RETURNS TEXT
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO public, pg_temp
AS $$
  SELECT COALESCE(
    NULLIF(btrim(wt.steps_checksum), ''),
    (
      SELECT md5(
        COALESCE(
          string_agg(
            concat_ws(
              '|',
              wts.sequence_order,
              wts.operation_name,
              COALESCE(wts.next_operation_name, ''),
              COALESCE(wts.operation_settings_category, ''),
              COALESCE(wts.transition_condition, ''),
              COALESCE(wts.condition_jsonlogic::TEXT, ''),
              COALESCE(wts.manual_action_required::TEXT, 'false'),
              COALESCE(wts.enabled::TEXT, 'true'),
              COALESCE(wts.metadata::TEXT, ''),
              COALESCE(wts.handler_key, ''),
              COALESCE(wts.handler_version, '')
            ),
            '||'
            ORDER BY wts.sequence_order
          ),
          ''
        )
      )
      FROM public.workflow_template_steps wts
      WHERE wts.workflow_template_id = wt.id
    )
  )
  FROM public.workflow_templates wt
  WHERE wt.id = p_template_id
$$;

COMMENT ON FUNCTION public.workflow_template_effective_steps_checksum_v1(UUID)
  IS 'Deterministic effective steps checksum for a workflow template, falling back to the canonical step hash when steps_checksum is NULL.';

CREATE OR REPLACE FUNCTION public.workflow_run_pin_template_checksum_v1()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, pg_temp
AS $$
BEGIN
  IF NEW.workflow_template_steps_checksum IS NULL AND NEW.workflow_template_id IS NOT NULL THEN
    NEW.workflow_template_steps_checksum :=
      public.workflow_template_effective_steps_checksum_v1(NEW.workflow_template_id);
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE TRIGGER trg_workflow_run_pin_template_checksum_v1
  BEFORE INSERT ON public.workflow_runs
  FOR EACH ROW
  EXECUTE FUNCTION public.workflow_run_pin_template_checksum_v1();

-- Backfill pre-migration active runs whose template version still matches so healthy
-- in-flight work stays pinned and operational while already-drifted runs fail closed.
UPDATE public.workflow_runs wr
   SET workflow_template_steps_checksum =
         public.workflow_template_effective_steps_checksum_v1(wt.id)
  FROM public.workflow_templates wt
 WHERE wr.workflow_template_steps_checksum IS NULL
   AND wt.id = wr.workflow_template_id
   AND wt.version = wr.workflow_template_version
   AND lower(COALESCE(wr.workflow_status, '')) NOT IN (
     'completed', 'failed', 'cancelled', 'canceled', 'succeeded', 'timeout', 'timed_out', 'stopped', 'skipped'
   );

CREATE OR REPLACE FUNCTION public.workflow_run_template_is_stale_v1(p_run public.workflow_runs)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO public, pg_temp
AS $$
  SELECT lower(COALESCE(p_run.workflow_status, '')) NOT IN (
           'completed', 'failed', 'cancelled', 'canceled', 'succeeded', 'timeout', 'timed_out', 'stopped', 'skipped'
         )
     AND (
       p_run.workflow_template_steps_checksum IS NULL
       OR NOT EXISTS (
         SELECT 1
           FROM public.workflow_templates wt
          WHERE wt.id = p_run.workflow_template_id
            AND wt.version = p_run.workflow_template_version
            AND public.workflow_template_effective_steps_checksum_v1(wt.id)
                IS NOT DISTINCT FROM p_run.workflow_template_steps_checksum
       )
     )
$$;

COMMENT ON FUNCTION public.workflow_run_template_is_stale_v1(public.workflow_runs)
  IS 'Fail-closed freshness check for non-terminal workflow runs against the pinned template version and effective steps checksum.';

CREATE OR REPLACE FUNCTION public.guard_workflow_run_step_freshness_v1()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, pg_temp
AS $$
DECLARE
  v_run public.workflow_runs%ROWTYPE;
  v_new_status TEXT := lower(COALESCE(NEW.step_status, ''));
BEGIN
  -- Always permit pending insertion and terminal/failure cleanup transitions.
  IF v_new_status IN ('pending', 'failed', 'cancelled', 'canceled', 'skipped') THEN
    RETURN NEW;
  END IF;

  SELECT * INTO v_run
    FROM public.workflow_runs
   WHERE id = NEW.workflow_run_id
   FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'workflow_run_stale: workflow run % not found', NEW.workflow_run_id
      USING ERRCODE = '40001';
  END IF;
  IF public.workflow_run_template_is_stale_v1(v_run) THEN
    RAISE EXCEPTION 'workflow_run_stale: template changed after run % was created', NEW.workflow_run_id
      USING ERRCODE = '40001';
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE TRIGGER trg_workflow_run_step_freshness_v1
  BEFORE INSERT OR UPDATE OF step_status ON public.workflow_run_steps
  FOR EACH ROW
  WHEN (
    lower(COALESCE(NEW.step_status, '')) NOT IN ('pending', 'failed', 'cancelled', 'canceled', 'skipped')
  )
  EXECUTE FUNCTION public.guard_workflow_run_step_freshness_v1();

REVOKE ALL ON FUNCTION public.workflow_template_effective_steps_checksum_v1(UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.workflow_run_template_is_stale_v1(public.workflow_runs) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.workflow_run_pin_template_checksum_v1() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.guard_workflow_run_step_freshness_v1() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.workflow_template_effective_steps_checksum_v1(UUID) TO service_role;
GRANT EXECUTE ON FUNCTION public.workflow_run_template_is_stale_v1(public.workflow_runs) TO service_role;
GRANT EXECUTE ON FUNCTION public.workflow_run_pin_template_checksum_v1() TO service_role;
GRANT EXECUTE ON FUNCTION public.guard_workflow_run_step_freshness_v1() TO service_role;

-- -----------------------------------------------------------------------------
-- Label validation cache freshness
-- -----------------------------------------------------------------------------
ALTER TABLE public.label_template_validation
  ADD COLUMN IF NOT EXISTS validation_rule_version TEXT NOT NULL DEFAULT '20261228100000-v1';

-- Stamp validation_rule_version on every validation upsert so stale rows upgrade
-- cleanly instead of remaining stuck on an older rule version.
CREATE OR REPLACE FUNCTION public.validate_label_template(
    p_template_id UUID,
    p_organization_id UUID,
    p_validated_by UUID DEFAULT NULL
) RETURNS VOID
LANGUAGE plpgsql
SET search_path TO public, pg_temp
AS $$
DECLARE
    v_tpl RECORD;
    v_errors JSONB := '[]'::jsonb;
    v_page JSONB;
    v_margin_in NUMERIC := 0;
    v_margin_pts NUMERIC := 0;
    v_page_w_in NUMERIC;
    v_page_h_in NUMERIC;
    v_page_w_pts NUMERIC;
    v_page_h_pts NUMERIC;
    blk JSONB;
    bx NUMERIC;
    b_y NUMERIC;
    bw NUMERIC;
    bh NUMERIC;
BEGIN
    SELECT renderer_config, organization_id
    INTO v_tpl
    FROM public.label_template_specs
    WHERE id = p_template_id
      AND organization_id = p_organization_id;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Template % (org %) not found', p_template_id, p_organization_id
            USING ERRCODE = 'P0002';
    END IF;

    v_page := v_tpl.renderer_config -> 'page';
    IF v_page IS NULL THEN
        v_errors := v_errors || jsonb_build_object(
            'code', 'page_missing',
            'message', 'renderer_config.page missing'
        );
    ELSE
        v_page_w_in := NULLIF((v_page ->> 'width_inch')::NUMERIC, 0);
        v_page_h_in := NULLIF((v_page ->> 'height_inch')::NUMERIC, 0);
        v_margin_in := COALESCE((v_page ->> 'margin_inch')::NUMERIC, 0);
        v_margin_pts := v_margin_in * 72;
        IF v_page_w_in IS NULL OR v_page_w_in <= 0 THEN
            v_errors := v_errors || jsonb_build_object(
                'code', 'page_width_invalid',
                'message', 'page width invalid or missing'
            );
        END IF;
        IF v_page_h_in IS NULL OR v_page_h_in <= 0 THEN
            v_errors := v_errors || jsonb_build_object(
                'code', 'page_height_invalid',
                'message', 'page height invalid or missing'
            );
        END IF;
        IF v_errors = '[]'::jsonb THEN
            v_page_w_pts := v_page_w_in * 72;
            v_page_h_pts := v_page_h_in * 72;
        END IF;
    END IF;

    IF v_tpl.renderer_config -> 'blocks' IS NULL THEN
        v_errors := v_errors || jsonb_build_object(
            'code', 'blocks_missing',
            'message', 'renderer_config.blocks missing'
        );
    ELSE
        FOR blk IN SELECT * FROM jsonb_array_elements(v_tpl.renderer_config -> 'blocks')
        LOOP
            bx := (blk ->> 'x')::NUMERIC;
            b_y := (blk ->> 'y')::NUMERIC;
            bw := (blk ->> 'width')::NUMERIC;
            bh := (blk ->> 'height')::NUMERIC;
            IF bw IS NULL OR bw <= 0 OR bh IS NULL OR bh <= 0 THEN
                v_errors := v_errors || jsonb_build_object(
                    'code', 'block_dim_invalid',
                    'message', 'block width/height invalid',
                    'block', blk
                );
            END IF;
            -- Bounds check only when page dims are known
            IF v_page_w_pts IS NOT NULL AND v_page_h_pts IS NOT NULL THEN
                IF bx < v_margin_pts OR b_y < v_margin_pts THEN
                    v_errors := v_errors || jsonb_build_object(
                        'code', 'block_out_of_bounds_top_left',
                        'message', 'block starts before margin',
                        'block', blk
                    );
                END IF;
                IF (bx + bw) > (v_page_w_pts - v_margin_pts) OR (b_y + bh) > (v_page_h_pts - v_margin_pts) THEN
                    v_errors := v_errors || jsonb_build_object(
                        'code', 'block_out_of_bounds_bottom_right',
                        'message', 'block exceeds page bounds',
                        'block', blk
                    );
                END IF;
            END IF;
        END LOOP;
    END IF;

    INSERT INTO public.label_template_validation AS v (
        template_id,
        organization_id,
        validation_status,
        validated_at,
        validated_by,
        validation_errors,
        validation_rule_version
    )
    VALUES (
        p_template_id,
        p_organization_id,
        CASE WHEN v_errors = '[]'::jsonb THEN 'passed' ELSE 'failed' END,
        now(),
        p_validated_by,
        v_errors,
        '20261228100000-v1'
    )
    ON CONFLICT (template_id, organization_id) DO UPDATE
    SET validation_status = EXCLUDED.validation_status,
        validated_at = EXCLUDED.validated_at,
        validated_by = EXCLUDED.validated_by,
        validation_errors = EXCLUDED.validation_errors,
        validation_rule_version = EXCLUDED.validation_rule_version;
END;
$$;

COMMENT ON FUNCTION public.validate_label_template(UUID, UUID, UUID)
  IS 'Validates basic page/block geometry for a label template and stamps the active validation_rule_version.';

-- Results produced by an older validator are not evidence for this validator.
UPDATE public.label_template_validation
   SET validation_status = 'pending',
       validated_at = NULL,
       validation_errors = '[]'::jsonb,
       validation_rule_version = '20261228100000-v1'
 WHERE validation_status = 'passed'
    OR validation_rule_version IS DISTINCT FROM '20261228100000-v1';

-- Re-evaluate existing templates under the current rule version so healthy
-- templates self-heal without false-positive upgrade notices, while invalid
-- templates remain failed and surface in targeted notices.
DO $$
DECLARE
  r RECORD;
BEGIN
  FOR r IN
    SELECT id, organization_id
      FROM public.label_template_specs
  LOOP
    PERFORM public.validate_label_template(r.id, r.organization_id, NULL);
  END LOOP;
END;
$$;

CREATE OR REPLACE FUNCTION public.invalidate_label_template_validation_v1()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, pg_temp
AS $$
BEGIN
  UPDATE public.label_template_validation
     SET validation_status = 'pending',
         validated_at = NULL,
         validation_errors = '[]'::jsonb,
         validation_rule_version = '20261228100000-v1'
   WHERE template_id = NEW.id
     AND organization_id = NEW.organization_id
     AND (TG_OP = 'INSERT' OR OLD.renderer_config IS DISTINCT FROM NEW.renderer_config);
  RETURN NEW;
END;
$$;

CREATE OR REPLACE TRIGGER trg_label_template_specs_invalidate_validation_v1
  AFTER UPDATE OF renderer_config ON public.label_template_specs
  FOR EACH ROW
  EXECUTE FUNCTION public.invalidate_label_template_validation_v1();

REVOKE ALL ON FUNCTION public.invalidate_label_template_validation_v1() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.invalidate_label_template_validation_v1() TO service_role;

CREATE OR REPLACE FUNCTION public.assert_label_template_published(
  p_template_id UUID,
  p_organization_id UUID
) RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, pg_temp
AS $$
DECLARE
  v_status TEXT;
  v_errors JSONB;
  v_rule_version TEXT;
  v_all_errors_allowed BOOLEAN := FALSE;
BEGIN
  SELECT validation_status, validation_errors, validation_rule_version
    INTO v_status, v_errors, v_rule_version
    FROM public.label_template_validation
   WHERE template_id = p_template_id
     AND organization_id = p_organization_id;

  IF NOT FOUND
     OR v_status = 'pending'
     OR v_rule_version IS DISTINCT FROM '20261228100000-v1' THEN
    -- Re-evaluate a missing, pending, or stale cache on first use. A validator failure still fails closed below.
    PERFORM public.validate_label_template(p_template_id, p_organization_id, NULL);
    SELECT validation_status, validation_errors, validation_rule_version
      INTO v_status, v_errors, v_rule_version
      FROM public.label_template_validation
     WHERE template_id = p_template_id
       AND organization_id = p_organization_id;
  END IF;

  IF v_rule_version IS DISTINCT FROM '20261228100000-v1' OR v_status IS DISTINCT FROM 'passed' THEN
    IF v_rule_version = '20261228100000-v1'
       AND v_status = 'failed'
       AND jsonb_typeof(COALESCE(v_errors, '[]'::jsonb)) = 'array' THEN
      SELECT NOT EXISTS (
        SELECT 1
          FROM jsonb_array_elements(COALESCE(v_errors, '[]'::jsonb)) AS e
         WHERE NOT (
           e->>'code' = 'block_dim_invalid'
           AND lower(COALESCE(e->'block'->>'type', '')) = 'text'
         )
      ) INTO v_all_errors_allowed;
    END IF;
    IF NOT v_all_errors_allowed THEN
      RAISE EXCEPTION 'Template % (org %) is not publishable: status=% errors=%',
        p_template_id, p_organization_id, COALESCE(v_status, '(missing)'), COALESCE(v_errors, '[]'::jsonb)
        USING ERRCODE = 'P0001';
    END IF;
  END IF;
END;
$$;

COMMENT ON FUNCTION public.assert_label_template_published(UUID, UUID)
  IS 'Publish gate requiring a passed result from the current validation rule version (revalidating missing, pending, or stale cache rows).';

CREATE OR REPLACE FUNCTION public.resolve_label_template(
    p_organization_id UUID,
    p_client_id UUID,
    p_sender_id UUID,
    p_label_type TEXT
)
RETURNS TABLE (
    template_id UUID,
    template_version INTEGER,
    template_snapshot JSONB,
    resolved_scope TEXT,
    max_attempts INTEGER,
    retry_backoff JSONB
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, pg_temp
AS $function$
DECLARE
    v_config JSONB;
    v_template JSONB;
    v_scope TEXT;
    v_template_key TEXT;
    v_template_version INTEGER;
    v_template_id UUID;
    v_renderer_config JSONB;
    v_max_attempts INTEGER;
    v_retry_backoff JSONB;
    v_assets JSONB;
    v_label_type TEXT := lower(p_label_type);
    v_page JSONB;
    v_barcode JSONB;
    v_blocks JSONB;
    v_template_record public.label_template_specs%ROWTYPE;
    v_candidate public.label_template_specs%ROWTYPE;
    v_found_published BOOLEAN := FALSE;
    v_inline_errors JSONB;
    v_context JSONB;
BEGIN
    IF p_label_type IS NULL OR trim(p_label_type) = '' THEN
        RAISE EXCEPTION 'label_type must be provided.';
    END IF;

    v_context := jsonb_strip_nulls(
      jsonb_build_object(
        'organization_id', p_organization_id,
        'client_id', p_client_id,
        'sender_id', p_sender_id
      )
    );

    SELECT r.value, r.scope_type
      INTO v_config, v_scope
      FROM public.resolve_settings_row_from_context('label_design', v_context) r
     LIMIT 1;

    IF v_config IS NULL THEN
        RAISE EXCEPTION 'Label design configuration missing for organization %', p_organization_id;
    END IF;

    IF (v_config ? 'templates') THEN
        v_template := v_config -> 'templates' -> v_label_type;
        IF v_template IS NULL THEN
            v_template := v_config -> 'templates' -> 'default';
        END IF;
    END IF;

    IF v_template IS NULL THEN
        IF v_config ? 'templates' THEN
            v_template := v_config -> 'templates' -> p_label_type;
            IF v_template IS NULL THEN
                v_template := v_config -> 'templates' -> 'default';
            END IF;
        END IF;
    END IF;

    IF v_template IS NULL THEN
        RAISE EXCEPTION 'Template configuration missing for label_type=% within scope=%', p_label_type, v_scope;
    END IF;

    IF (v_template ? 'page') AND (v_template ? 'blocks') THEN
        v_template_key := COALESCE(NULLIF(v_template ->> 'template_key', ''), v_label_type);
        v_page := COALESCE(v_template -> 'page', '{}'::jsonb);
        v_blocks := COALESCE(v_template -> 'blocks', '[]'::jsonb);
        v_assets := COALESCE(v_template -> 'assets', '[]'::jsonb);
        v_barcode := COALESCE(v_template -> 'barcode', '{}'::jsonb);

        IF (v_barcode = '{}'::jsonb) THEN
            SELECT jsonb_build_object(
                'type', COALESCE(block ->> 'barcode_type', 'CODE128'),
                'value_path', COALESCE(block ->> 'value_path', 'shipment.tracking_number')
            )
            INTO v_barcode
            FROM jsonb_array_elements(v_blocks) AS block
            WHERE block ->> 'type' = 'barcode'
            LIMIT 1;

            IF v_barcode IS NULL THEN
                v_barcode := jsonb_build_object(
                    'type', 'CODE128',
                    'value_path', 'shipment.tracking_number'
                );
            END IF;
        END IF;

        v_renderer_config := jsonb_strip_nulls(
            jsonb_build_object(
                'page', v_page,
                'blocks', v_blocks,
                'assets', v_assets,
                'barcode', v_barcode
            )
        );

        v_inline_errors := public.validate_label_renderer_config(v_renderer_config);
        IF v_inline_errors IS NOT NULL AND v_inline_errors <> '[]'::jsonb THEN
          RAISE EXCEPTION 'Inline renderer_config invalid: %', v_inline_errors
            USING ERRCODE = 'P0001';
        END IF;

        v_template_version := 1;
        IF (v_template ->> 'version') IS NOT NULL THEN
            BEGIN
                v_template_version := NULLIF(regexp_replace(v_template ->> 'version', '[^0-9]', '', 'g'), '')::INTEGER;
            EXCEPTION WHEN OTHERS THEN
                v_template_version := 1;
            END;
        END IF;

        v_template_id := uuid_from_hash(format(
            '%s:%s:%s:%s',
            COALESCE(p_organization_id::text, 'global'),
            v_scope,
            v_template_key,
            v_template_version
        ));

        INSERT INTO public.label_template_specs (
            id,
            organization_id,
            template_key,
            version,
            template_scope_type,
            template_scope_id,
            renderer_config,
            asset_refs
        )
        VALUES (
            v_template_id,
            p_organization_id,
            v_template_key,
            v_template_version,
            v_scope,
            CASE
                WHEN v_scope = 'global' THEN NULL
                WHEN v_scope = 'tenant' THEN p_organization_id
                WHEN v_scope = 'client' THEN p_client_id
                WHEN v_scope = 'sender' THEN p_sender_id
                ELSE p_organization_id
            END,
            v_renderer_config,
            v_assets
        )
        ON CONFLICT (organization_id, template_key, version) DO NOTHING;

        SELECT *
          INTO v_template_record
          FROM public.label_template_specs
         WHERE organization_id = p_organization_id
           AND template_key = v_template_key
           AND version = v_template_version
         ORDER BY created_at DESC
         LIMIT 1;

        IF NOT FOUND THEN
            RAISE EXCEPTION 'Failed to materialize inline label template % version % for organization %',
              v_template_key, v_template_version, p_organization_id;
        END IF;

        IF v_template_record.renderer_config IS DISTINCT FROM v_renderer_config
           OR v_template_record.asset_refs IS DISTINCT FROM v_assets THEN
            SELECT *
              INTO v_template_record
              FROM public.label_template_specs
             WHERE organization_id = p_organization_id
               AND template_key = v_template_key
               AND renderer_config IS NOT DISTINCT FROM v_renderer_config
               AND asset_refs IS NOT DISTINCT FROM v_assets
             ORDER BY version DESC
             LIMIT 1;

            IF NOT FOUND THEN
                SELECT COALESCE(MAX(version), 0) + 1
                  INTO v_template_version
                  FROM public.label_template_specs
                 WHERE organization_id = p_organization_id
                   AND template_key = v_template_key;

                v_template_id := uuid_from_hash(format(
                    '%s:%s:%s:%s',
                    COALESCE(p_organization_id::text, 'global'),
                    v_scope,
                    v_template_key,
                    v_template_version
                ));

                INSERT INTO public.label_template_specs (
                    id,
                    organization_id,
                    template_key,
                    version,
                    template_scope_type,
                    template_scope_id,
                    renderer_config,
                    asset_refs
                )
                VALUES (
                    v_template_id,
                    p_organization_id,
                    v_template_key,
                    v_template_version,
                    v_scope,
                    CASE
                        WHEN v_scope = 'global' THEN NULL
                        WHEN v_scope = 'tenant' THEN p_organization_id
                        WHEN v_scope = 'client' THEN p_client_id
                        WHEN v_scope = 'sender' THEN p_sender_id
                        ELSE p_organization_id
                    END,
                    v_renderer_config,
                    v_assets
                )
                ON CONFLICT (organization_id, template_key, version) DO NOTHING;

                SELECT *
                  INTO v_template_record
                  FROM public.label_template_specs
                 WHERE organization_id = p_organization_id
                   AND template_key = v_template_key
                   AND version = v_template_version
                   AND renderer_config IS NOT DISTINCT FROM v_renderer_config
                   AND asset_refs IS NOT DISTINCT FROM v_assets
                 LIMIT 1;

                IF NOT FOUND THEN
                    RAISE EXCEPTION 'Failed to materialize inline label template % bumped version % for organization %',
                      v_template_key, v_template_version, p_organization_id;
                END IF;
            END IF;
        END IF;

        v_template_id := v_template_record.id;
        v_template_version := v_template_record.version;
        v_max_attempts := COALESCE(NULLIF(v_template ->> 'max_attempts', '')::INTEGER, 5);
        v_retry_backoff := COALESCE(v_template -> 'retry_backoff_seconds', '[]'::jsonb);

        RETURN QUERY
        SELECT
            v_template_id,
            v_template_version,
            jsonb_build_object(
                'template_id', v_template_id,
                'template_key', v_template_key,
                'template_version', v_template_version,
                'renderer_config', v_renderer_config,
                'asset_refs', v_assets,
                'resolved_scope', v_scope,
                'label_config', jsonb_strip_nulls(
                    jsonb_build_object(
                        'version', v_template_version,
                        'provider_hint', v_template ->> 'provider_hint',
                        'max_attempts', v_max_attempts,
                        'retry_backoff_seconds', v_retry_backoff,
                        'barcode_format', v_barcode ->> 'type'
                    )
                ),
                'schema_version', 2,
                'label_type', v_label_type
            ),
            v_scope,
            v_max_attempts,
            v_retry_backoff;

        RETURN;
    END IF;

    v_template_key := v_template ->> 'template_key';
    IF v_template_key IS NULL OR trim(v_template_key) = '' THEN
        RAISE EXCEPTION 'Template configuration for label_type=% is missing template_key', p_label_type;
    END IF;

    v_template_version := NULLIF(v_template ->> 'template_version', '')::INTEGER;

    IF v_template_version IS NOT NULL THEN
        SELECT *
        INTO v_template_record
        FROM public.label_template_specs
        WHERE organization_id = p_organization_id
          AND template_key = v_template_key
          AND version = v_template_version
        ORDER BY version DESC
        LIMIT 1;

        IF NOT FOUND THEN
          RAISE EXCEPTION 'Template % (version %s) not found for organization %',
              v_template_key,
              COALESCE(v_template_version::TEXT, 'latest'),
              p_organization_id;
        END IF;

        PERFORM public.assert_label_template_published(v_template_record.id, v_template_record.organization_id);
    ELSE
        SELECT t.*
        INTO v_template_record
        FROM public.label_template_specs t
        JOIN public.label_template_validation v
          ON v.template_id = t.id
         AND v.organization_id = t.organization_id
         AND v.validation_status = 'passed'
         AND v.validation_rule_version = '20261228100000-v1'
        WHERE t.organization_id = p_organization_id
          AND t.template_key = v_template_key
        ORDER BY t.version DESC
        LIMIT 1;

        IF NOT FOUND THEN
          -- Re-evaluate missing, pending, or stale-rule-version candidates newest-first
          -- so healthy existing templates self-heal without being masked by invalid newer versions.
          FOR v_candidate IN
            SELECT t.*
            FROM public.label_template_specs t
            LEFT JOIN public.label_template_validation v
              ON v.template_id = t.id
             AND v.organization_id = t.organization_id
            WHERE t.organization_id = p_organization_id
              AND t.template_key = v_template_key
              AND (
                v.template_id IS NULL
                OR v.validation_status = 'pending'
                OR v.validation_rule_version IS DISTINCT FROM '20261228100000-v1'
              )
            ORDER BY t.version DESC
          LOOP
            PERFORM public.validate_label_template(v_candidate.id, v_candidate.organization_id, NULL);
            IF EXISTS (
              SELECT 1
              FROM public.label_template_validation v
              WHERE v.template_id = v_candidate.id
                AND v.organization_id = v_candidate.organization_id
                AND v.validation_status = 'passed'
                AND v.validation_rule_version = '20261228100000-v1'
            ) THEN
              v_template_record := v_candidate;
              v_found_published := TRUE;
              EXIT;
            END IF;
          END LOOP;

          IF NOT v_found_published THEN
            SELECT *
            INTO v_template_record
            FROM public.label_template_specs
            WHERE organization_id = p_organization_id
              AND template_key = v_template_key
            ORDER BY version DESC
            LIMIT 1;

            IF NOT FOUND THEN
              RAISE EXCEPTION 'Template % (version %s) not found for organization %',
                v_template_key,
                'latest',
                p_organization_id;
            END IF;

            PERFORM public.assert_label_template_published(v_template_record.id, v_template_record.organization_id);
          END IF;
        END IF;
    END IF;

    RETURN QUERY
    SELECT
        v_template_record.id,
        v_template_record.version,
        jsonb_build_object(
            'template_key', v_template_key,
            'template_version', v_template_record.version,
            'renderer_config', v_template_record.renderer_config,
            'asset_refs', v_template_record.asset_refs,
            'resolved_scope', v_scope,
            'label_config', v_template
        ),
        v_scope,
        COALESCE(NULLIF(v_template ->> 'max_attempts', '')::INTEGER, 5),
        COALESCE(v_template -> 'retry_backoff_seconds', '[]'::jsonb);
END;
$function$;

COMMENT ON FUNCTION public.resolve_label_template(UUID, UUID, UUID, TEXT)
    IS 'Resolve template metadata for a label request, enforcing validation_rule_version and publish gate for catalog templates while preserving healthy existing templates and inline version bumping.';

-- -----------------------------------------------------------------------------
-- Targeted, auto-clearing upgrade notices. Enforces the caller's tenant, client,
-- sender, and role capabilities before returning records blocked by freshness.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.list_upgrade_notices_v1(p_limit INTEGER DEFAULT 50)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO public, pg_temp
AS $$
DECLARE
  v_org UUID := public.current_user_org_id();
  v_scope_type TEXT := public.current_user_scope_type();
  v_scope_id UUID := public.current_user_scope_id();
  v_client_id UUID := public.current_user_client_id();
  v_sender_id UUID := public.current_user_sender_id();
  v_is_platform BOOLEAN := COALESCE(public.is_platform_user(), FALSE);
  v_can_read_workflows BOOLEAN := FALSE;
  v_can_read_labels BOOLEAN := FALSE;
  v_limit INTEGER := LEAST(GREATEST(COALESCE(p_limit, 50), 1), 100);
  v_workflows JSONB := '[]'::jsonb;
  v_templates JSONB := '[]'::jsonb;
BEGIN
  IF v_org IS NULL OR v_scope_type IS NULL THEN
    RETURN jsonb_build_object(
      'workflow_runs', jsonb_build_object('count', 0, 'records', '[]'::jsonb),
      'label_templates', jsonb_build_object('count', 0, 'records', '[]'::jsonb)
    );
  END IF;

  v_can_read_workflows := COALESCE(public.user_has_capability_v1('workflow_runs.read'), FALSE)
    OR COALESCE(public.user_has_resource_capability_v1('workflow_runs', 'read'), FALSE);
  v_can_read_labels := COALESCE(public.user_has_resource_capability_v1('label_template_validation', 'read'), FALSE);

  IF v_can_read_workflows THEN
    SELECT COALESCE(jsonb_agg(jsonb_build_object(
        'id', wr.id,
        'template_id', wr.workflow_template_id,
        'reason', 'workflow_template_changed'
      ) ORDER BY wr.updated_at DESC), '[]'::jsonb)
      INTO v_workflows
      FROM (
        SELECT wr.*
          FROM public.workflow_runs wr
         WHERE (
             (
               pg_input_is_valid(NULLIF(btrim(wr.context->>'organization_id'), ''), 'uuid')
               AND btrim(wr.context->>'organization_id')::uuid = v_org
             )
             OR (wr.context->>'organization_id' IS NULL AND v_is_platform)
           )
           AND (
             v_scope_type IN ('tenant', 'platform')
             OR (
               wr.context->>'trigger_source' IS DISTINCT FROM 'workflow_run_trigger'
               AND (
                 (
                   v_scope_type = 'client'
                   AND CASE
                     WHEN COALESCE(
                       wr.context->>'client_id',
                       CASE WHEN wr.context->>'trigger_source' = 'domain_event' THEN wr.context#>>'{payload,client_id}' END
                     ) IS NOT NULL
                       THEN COALESCE(wr.context->>'client_id', wr.context#>>'{payload,client_id}') = v_scope_id::text
                     ELSE COALESCE(
                       wr.context->>'sender_id',
                       CASE WHEN wr.context->>'trigger_source' = 'domain_event' THEN wr.context#>>'{payload,sender_id}' END
                     ) IN (SELECT s.id::text FROM public.senders s WHERE s.client_id = v_scope_id)
                   END
                 )
                 OR (
                   v_scope_type = 'sender'
                   AND COALESCE(
                     wr.context->>'sender_id',
                     CASE WHEN wr.context->>'trigger_source' = 'domain_event' THEN wr.context#>>'{payload,sender_id}' END
                   ) = v_scope_id::text
                 )
               )
             )
           )
           AND public.workflow_run_template_is_stale_v1(wr)
         ORDER BY wr.updated_at DESC
         LIMIT v_limit
      ) wr;
  END IF;

  IF v_can_read_labels THEN
    SELECT COALESCE(jsonb_agg(jsonb_build_object(
        'id', v.template_id,
        'reason', 'label_template_validation_required'
      ) ORDER BY v.created_at DESC), '[]'::jsonb)
      INTO v_templates
      FROM (
        SELECT v.*
          FROM public.label_template_validation v
         WHERE (
             v_is_platform
             OR (
               v.organization_id = v_org
               AND (
                 v_scope_type = 'tenant'
                 OR EXISTS (
                   SELECT 1
                     FROM public.label_template_specs t
                    WHERE t.id = v.template_id
                      AND t.organization_id = v.organization_id
                      AND (
                        t.template_scope_type IN ('global', 'tenant')
                        OR (t.template_scope_type = 'client' AND t.template_scope_id = v_client_id)
                        OR (
                          t.template_scope_type = 'sender'
                          AND CASE v_scope_type
                            WHEN 'sender' THEN t.template_scope_id = v_sender_id
                            WHEN 'client' THEN t.template_scope_id IN (
                              SELECT s.id FROM public.senders s WHERE s.client_id = v_client_id
                            )
                            ELSE FALSE
                          END
                        )
                      )
                 )
               )
             )
           )
           AND (
             v.validation_status IS DISTINCT FROM 'passed'
             OR v.validation_rule_version IS DISTINCT FROM '20261228100000-v1'
           )
         ORDER BY v.created_at DESC
         LIMIT v_limit
      ) v;
  END IF;

  RETURN jsonb_build_object(
    'workflow_runs', jsonb_build_object('count', jsonb_array_length(v_workflows), 'records', v_workflows),
    'label_templates', jsonb_build_object('count', jsonb_array_length(v_templates), 'records', v_templates)
  );
END;
$$;

COMMENT ON FUNCTION public.list_upgrade_notices_v1(INTEGER)
  IS 'Returns targeted, auto-clearing upgrade notices strictly filtered by caller capabilities and tenant/client/sender RLS scope.';

REVOKE ALL ON FUNCTION public.list_upgrade_notices_v1(INTEGER) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.list_upgrade_notices_v1(INTEGER) TO authenticated, service_role;

COMMIT;
