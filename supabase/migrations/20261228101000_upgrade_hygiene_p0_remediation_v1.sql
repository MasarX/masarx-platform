-- Upgrade hygiene P0 remediation v1 (append-only follow-up to 20261228100000)
-- 1. Restores the complete label validation contract in public.validate_label_template:
--    - delegates page/block/overlap validation to public.validate_label_renderer_config
--    - enforces label_sections containment and sections_pending semantics
--    - enforces label_design_tokens floors (min_font_size, barcode_min_module_width, barcode_min_height)
--    - avoids unsafe ::NUMERIC casts via public.__label_try_numeric and jsonb_typeof guards
--    - stamps active validation_rule_version ('20261228101000-v1') on every upsert
-- 2. Preserves immutability of public.label_template_specs (trg_label_template_specs_prevent_update),
--    disables the unreachable label_template_specs renderer_config invalidation trigger,
--    and installs UPDATE/DELETE invalidation triggers on mutable label_sections and label_design_tokens.
-- 3. Hardens public.assert_label_template_published so empty/null/malformed validation_errors
--    and invalid text block dimensions fail closed instead of bypassing the publish gate.
-- 4. Updates rule-version checks in resolve_label_template and list_upgrade_notices_v1 while
--    preserving all prior workflow freshness, scoped notices, grants, and allowlist invariants.

BEGIN;
SET LOCAL lock_timeout = '10s';
SET search_path TO public, extensions, pg_temp;

ALTER TABLE public.label_template_validation
  ALTER COLUMN validation_rule_version SET DEFAULT '20261228101000-v1';

-- -----------------------------------------------------------------------------
-- Restore complete label validation contract + safe numeric parsing + rule stamp
-- -----------------------------------------------------------------------------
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
    v_tokens JSONB := '{}'::jsonb;
    v_has_sections BOOLEAN := FALSE;
    v_has_sectioned_blocks BOOLEAN := FALSE;
    v_validation_status TEXT := 'passed';
    blk JSONB;
    bx NUMERIC;
    b_y NUMERIC;
    bw NUMERIC;
    bh NUMERIC;
    v_font_size NUMERIC;
    v_min_font_size NUMERIC;
    v_module_width NUMERIC;
    v_min_module_width NUMERIC;
    v_barcode_min_height NUMERIC;
    v_section_key TEXT;
    s RECORD;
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

    v_errors := COALESCE(public.validate_label_renderer_config(v_tpl.renderer_config), '[]'::jsonb);

    -- Detect presence of sectioned blocks (preserve contract: any present section_key is sectioned).
    IF jsonb_typeof(v_tpl.renderer_config) = 'object'
       AND jsonb_typeof(v_tpl.renderer_config -> 'blocks') = 'array' THEN
        FOR blk IN SELECT * FROM jsonb_array_elements(v_tpl.renderer_config -> 'blocks')
        LOOP
            CONTINUE WHEN jsonb_typeof(blk) <> 'object';
            IF blk ? 'section_key' THEN
                v_has_sectioned_blocks := TRUE;
                EXIT;
            END IF;
        END LOOP;
    END IF;

    -- Load optional design tokens.
    SELECT COALESCE(jsonb_object_agg(token_key, value), '{}'::jsonb)
    INTO v_tokens
    FROM public.label_design_tokens
    WHERE template_id = p_template_id
      AND organization_id = p_organization_id;

    -- Validate configured numeric floor tokens upfront so malformed floors fail closed
    -- instead of being silently ignored and letting below-floor templates pass.
    IF v_tokens ? 'min_font_size' THEN
        IF jsonb_typeof(v_tokens -> 'min_font_size') IN ('number', 'string') THEN
            v_min_font_size := public.__label_try_numeric(v_tokens ->> 'min_font_size');
        END IF;
        IF v_min_font_size IS NULL
           OR v_min_font_size <= 0
           OR NOT (v_min_font_size < 'Infinity'::numeric) THEN
            v_errors := v_errors || jsonb_build_object(
                'code', 'design_token_invalid',
                'message', 'min_font_size design token must be a positive finite number',
                'token_key', 'min_font_size',
                'value', v_tokens -> 'min_font_size'
            );
            v_min_font_size := NULL;
        END IF;
    END IF;

    IF v_tokens ? 'barcode_min_module_width' THEN
        IF jsonb_typeof(v_tokens -> 'barcode_min_module_width') IN ('number', 'string') THEN
            v_min_module_width := public.__label_try_numeric(v_tokens ->> 'barcode_min_module_width');
        END IF;
        IF v_min_module_width IS NULL
           OR v_min_module_width <= 0
           OR NOT (v_min_module_width < 'Infinity'::numeric) THEN
            v_errors := v_errors || jsonb_build_object(
                'code', 'design_token_invalid',
                'message', 'barcode_min_module_width design token must be a positive finite number',
                'token_key', 'barcode_min_module_width',
                'value', v_tokens -> 'barcode_min_module_width'
            );
            v_min_module_width := NULL;
        END IF;
    END IF;

    IF v_tokens ? 'barcode_min_height' THEN
        IF jsonb_typeof(v_tokens -> 'barcode_min_height') IN ('number', 'string') THEN
            v_barcode_min_height := public.__label_try_numeric(v_tokens ->> 'barcode_min_height');
        END IF;
        IF v_barcode_min_height IS NULL
           OR v_barcode_min_height <= 0
           OR NOT (v_barcode_min_height < 'Infinity'::numeric) THEN
            v_errors := v_errors || jsonb_build_object(
                'code', 'design_token_invalid',
                'message', 'barcode_min_height design token must be a positive finite number',
                'token_key', 'barcode_min_height',
                'value', v_tokens -> 'barcode_min_height'
            );
            v_barcode_min_height := NULL;
        END IF;
    END IF;

    -- Detect presence of sections.
    SELECT EXISTS(
        SELECT 1
        FROM public.label_sections
        WHERE template_id = p_template_id
          AND organization_id = p_organization_id
        LIMIT 1
    )
    INTO v_has_sections;

    IF jsonb_typeof(v_tpl.renderer_config) = 'object'
       AND jsonb_typeof(v_tpl.renderer_config -> 'blocks') = 'array' THEN
        FOR blk IN SELECT * FROM jsonb_array_elements(v_tpl.renderer_config -> 'blocks')
        LOOP
            CONTINUE WHEN jsonb_typeof(blk) <> 'object';

            bx := CASE
                WHEN jsonb_typeof(blk -> 'x') IN ('number', 'string')
                    THEN public.__label_try_numeric(blk ->> 'x')
                ELSE NULL
            END;
            b_y := CASE
                WHEN jsonb_typeof(blk -> 'y') IN ('number', 'string')
                    THEN public.__label_try_numeric(blk ->> 'y')
                ELSE NULL
            END;
            bw := CASE
                WHEN jsonb_typeof(blk -> 'width') IN ('number', 'string')
                    THEN public.__label_try_numeric(blk ->> 'width')
                ELSE NULL
            END;
            bh := CASE
                WHEN jsonb_typeof(blk -> 'height') IN ('number', 'string')
                    THEN public.__label_try_numeric(blk ->> 'height')
                ELSE NULL
            END;

            -- Token-aware font size floor (design-time minimums; safe numeric parsing).
            IF blk ? 'font_size' AND v_min_font_size IS NOT NULL THEN
                v_font_size := CASE
                    WHEN jsonb_typeof(blk -> 'font_size') IN ('number', 'string')
                        THEN public.__label_try_numeric(blk ->> 'font_size')
                    ELSE NULL
                END;
                IF v_font_size IS NULL OR NOT (v_font_size < 'Infinity'::numeric) THEN
                    IF jsonb_typeof(blk -> 'font_size') <> 'null' THEN
                        v_errors := v_errors || jsonb_build_object(
                            'code', 'font_size_invalid',
                            'message', 'font size is not a finite numeric value',
                            'block', blk
                        );
                    END IF;
                ELSIF v_font_size < v_min_font_size THEN
                    v_errors := v_errors || jsonb_build_object(
                        'code', 'font_size_below_min',
                        'message', 'font size below min_font_size token',
                        'block', blk
                    );
                END IF;
            END IF;

            -- Barcode minimums via tokens (safe numeric parsing).
            IF lower(COALESCE(blk ->> 'type', '')) = 'barcode' THEN
                IF v_min_module_width IS NOT NULL AND blk ? 'module_width' THEN
                    v_module_width := CASE
                        WHEN jsonb_typeof(blk -> 'module_width') IN ('number', 'string')
                            THEN public.__label_try_numeric(blk ->> 'module_width')
                        ELSE NULL
                    END;
                    IF v_module_width IS NULL OR NOT (v_module_width < 'Infinity'::numeric) THEN
                        IF jsonb_typeof(blk -> 'module_width') <> 'null' THEN
                            v_errors := v_errors || jsonb_build_object(
                                'code', 'barcode_module_width_invalid',
                                'message', 'barcode module_width is not a finite numeric value',
                                'block', blk
                            );
                        END IF;
                    ELSIF v_module_width < v_min_module_width THEN
                        v_errors := v_errors || jsonb_build_object(
                            'code', 'barcode_module_width_below_min',
                            'message', 'barcode module_width below minimum token',
                            'block', blk
                        );
                    END IF;
                END IF;

                IF v_barcode_min_height IS NOT NULL AND blk ? 'height' THEN
                    IF bh IS NULL OR NOT (bh < 'Infinity'::numeric) THEN
                        IF jsonb_typeof(blk -> 'height') <> 'null' THEN
                            v_errors := v_errors || jsonb_build_object(
                                'code', 'barcode_height_invalid',
                                'message', 'barcode height is not a finite numeric value',
                                'block', blk
                            );
                        END IF;
                    ELSIF bh < v_barcode_min_height THEN
                        v_errors := v_errors || jsonb_build_object(
                            'code', 'barcode_height_below_min',
                            'message', 'barcode height below minimum token',
                            'block', blk
                        );
                    END IF;
                END IF;
            END IF;

            -- Section containment: enforce whenever sections exist for this template
            -- and the block carries a section_key (including empty/null/non-string values).
            IF v_has_sections AND blk ? 'section_key' THEN
                v_section_key := CASE
                    WHEN jsonb_typeof(blk -> 'section_key') = 'string'
                        THEN NULLIF(btrim(blk ->> 'section_key'), '')
                    ELSE NULL
                END;

                IF v_section_key IS NOT NULL THEN
                    SELECT *
                    INTO s
                    FROM public.label_sections
                    WHERE template_id = p_template_id
                      AND organization_id = p_organization_id
                      AND section_key = blk ->> 'section_key'
                    LIMIT 1;
                ELSE
                    SELECT *
                    INTO s
                    FROM public.label_sections
                    WHERE FALSE;
                END IF;

                IF NOT FOUND THEN
                    v_errors := v_errors || jsonb_build_object(
                        'code', 'section_missing',
                        'message', 'block references missing section',
                        'block', blk
                    );
                ELSE
                    IF bx IS NULL OR b_y IS NULL OR bw IS NULL OR bh IS NULL
                       OR NOT (
                           bx > '-Infinity'::numeric AND bx < 'Infinity'::numeric
                           AND b_y > '-Infinity'::numeric AND b_y < 'Infinity'::numeric
                           AND bw > '-Infinity'::numeric AND bw < 'Infinity'::numeric
                           AND bh > '-Infinity'::numeric AND bh < 'Infinity'::numeric
                       ) THEN
                        v_errors := v_errors || jsonb_build_object(
                            'code', 'block_dim_missing_for_section',
                            'message', 'block requires x/y/width/height for section containment',
                            'block', blk,
                            'section_key', s.section_key
                        );
                    ELSIF bx < s.x + s.padding_left
                          OR b_y < s.y + s.padding_top
                          OR (bx + bw) > (s.x + s.width - s.padding_right)
                          OR (b_y + bh) > (s.y + s.height - s.padding_bottom) THEN
                        v_errors := v_errors || jsonb_build_object(
                            'code', 'block_outside_section',
                            'message', 'block exceeds section bounds',
                            'block', blk,
                            'section_key', s.section_key
                        );
                    END IF;
                END IF;
            END IF;
        END LOOP;
    END IF;

    -- Preserve sections_pending semantics when sectioned blocks exist before sections are inserted.
    IF v_errors = '[]'::jsonb THEN
        IF v_has_sectioned_blocks AND NOT v_has_sections THEN
            v_validation_status := 'pending';
            v_errors := v_errors || jsonb_build_object(
                'code', 'sections_pending',
                'message', 'Template has section_key blocks but no label_sections rows yet; insert sections then revalidate.'
            );
        ELSE
            v_validation_status := 'passed';
        END IF;
    ELSE
        v_validation_status := 'failed';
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
        v_validation_status,
        now(),
        p_validated_by,
        v_errors,
        '20261228101000-v1'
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
  IS 'Validates renderer_config plus section containment, design token floors, and sections_pending semantics with safe numeric parsing and rule version stamping.';

-- Invalidate cached validation rows stamped by older validators and re-evaluate
-- every existing template under the restored contract.
UPDATE public.label_template_validation
   SET validation_status = 'pending',
       validated_at = NULL,
       validation_errors = '[]'::jsonb,
       validation_rule_version = '20261228101000-v1'
 WHERE validation_rule_version IS DISTINCT FROM '20261228101000-v1';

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

-- -----------------------------------------------------------------------------
-- Replace unreachable label_template_specs invalidation path with UPDATE/DELETE
-- invalidation on mutable label_sections and label_design_tokens while preserving
-- label_template_specs immutability (trg_label_template_specs_prevent_update).
-- -----------------------------------------------------------------------------
ALTER TABLE public.label_template_specs
  DISABLE TRIGGER trg_label_template_specs_invalidate_validation_v1;

CREATE OR REPLACE FUNCTION public.invalidate_label_template_validation_v1()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, pg_temp
AS $$
BEGIN
  -- label_template_specs is immutable; guard defensively in case the disabled legacy trigger is ever invoked.
  IF TG_TABLE_NAME = 'label_template_specs' THEN
    RETURN COALESCE(NEW, OLD);
  END IF;

  IF TG_OP = 'DELETE' THEN
    UPDATE public.label_template_validation
       SET validation_status = 'pending',
           validated_at = NULL,
           validation_errors = '[]'::jsonb,
           validation_rule_version = '20261228101000-v1'
     WHERE template_id = OLD.template_id
       AND organization_id = OLD.organization_id;
    RETURN OLD;
  END IF;

  IF TG_OP = 'UPDATE' AND OLD IS DISTINCT FROM NEW THEN
    UPDATE public.label_template_validation
       SET validation_status = 'pending',
           validated_at = NULL,
           validation_errors = '[]'::jsonb,
           validation_rule_version = '20261228101000-v1'
     WHERE (template_id = NEW.template_id AND organization_id = NEW.organization_id)
        OR (template_id = OLD.template_id AND organization_id = OLD.organization_id);
  END IF;

  RETURN NEW;
END;
$$;

COMMENT ON FUNCTION public.invalidate_label_template_validation_v1()
  IS 'Invalidates cached label_template_validation rows to pending when mutable label_sections or label_design_tokens are updated or deleted.';

CREATE OR REPLACE TRIGGER trg_label_sections_invalidate_validation_v1
  AFTER UPDATE OR DELETE ON public.label_sections
  FOR EACH ROW
  EXECUTE FUNCTION public.invalidate_label_template_validation_v1();

CREATE OR REPLACE TRIGGER trg_label_design_tokens_invalidate_validation_v1
  AFTER UPDATE OR DELETE ON public.label_design_tokens
  FOR EACH ROW
  EXECUTE FUNCTION public.invalidate_label_template_validation_v1();

REVOKE ALL ON FUNCTION public.invalidate_label_template_validation_v1() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.invalidate_label_template_validation_v1() TO service_role;

-- -----------------------------------------------------------------------------
-- Harden assert_label_template_published text-only exception (fail closed on
-- empty/null/malformed validation_errors, missing code, or non-positive dims).
-- -----------------------------------------------------------------------------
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
     OR v_rule_version IS DISTINCT FROM '20261228101000-v1' THEN
    -- Re-evaluate a missing, pending, or stale cache on first use. A validator failure still fails closed below.
    PERFORM public.validate_label_template(p_template_id, p_organization_id, NULL);
    SELECT validation_status, validation_errors, validation_rule_version
      INTO v_status, v_errors, v_rule_version
      FROM public.label_template_validation
     WHERE template_id = p_template_id
       AND organization_id = p_organization_id;
  END IF;

  IF v_rule_version IS DISTINCT FROM '20261228101000-v1' OR v_status IS DISTINCT FROM 'passed' THEN
    IF v_rule_version = '20261228101000-v1'
       AND v_status = 'failed'
       AND v_errors IS NOT NULL
       AND jsonb_typeof(v_errors) = 'array'
       AND jsonb_array_length(v_errors) > 0 THEN
      SELECT NOT EXISTS (
        SELECT 1
          FROM jsonb_array_elements(v_errors) AS e
         WHERE (
           COALESCE(jsonb_typeof(e), '') = 'object'
           AND COALESCE(e->>'code', '') = 'block_dim_invalid'
           AND COALESCE(jsonb_typeof(e->'block'), '') = 'object'
           AND lower(COALESCE(e->'block'->>'type', '')) = 'text'
           AND (
             NOT (e->'block' ? 'width')
             OR jsonb_typeof(e->'block'->'width') = 'null'
             OR (
               jsonb_typeof(e->'block'->'width') IN ('number', 'string')
               AND public.__label_try_numeric(e->'block'->>'width') > 0
               AND public.__label_try_numeric(e->'block'->>'width') < 'Infinity'::numeric
             )
           )
           AND (
             NOT (e->'block' ? 'height')
             OR jsonb_typeof(e->'block'->'height') = 'null'
             OR (
               jsonb_typeof(e->'block'->'height') IN ('number', 'string')
               AND public.__label_try_numeric(e->'block'->>'height') > 0
               AND public.__label_try_numeric(e->'block'->>'height') < 'Infinity'::numeric
             )
           )
           AND (
             NOT (e->'block' ? 'width')
             OR jsonb_typeof(e->'block'->'width') = 'null'
             OR NOT (e->'block' ? 'height')
             OR jsonb_typeof(e->'block'->'height') = 'null'
           )
         ) IS NOT TRUE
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
  IS 'Publish gate requiring a passed result from the active validation_rule_version, failing closed on empty/null/malformed errors and only allowing explicit text-block dimension omissions.';

REVOKE ALL ON FUNCTION public.assert_label_template_published(UUID, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.assert_label_template_published(UUID, UUID) TO service_role;

-- -----------------------------------------------------------------------------
-- Update resolve_label_template and list_upgrade_notices_v1 to active rule version
-- while preserving all prior resolution, inline bump, RLS, and capability rules.
-- -----------------------------------------------------------------------------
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
         AND v.validation_rule_version = '20261228101000-v1'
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
                OR v.validation_rule_version IS DISTINCT FROM '20261228101000-v1'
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
                AND v.validation_rule_version = '20261228101000-v1'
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
             OR v.validation_rule_version IS DISTINCT FROM '20261228101000-v1'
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
