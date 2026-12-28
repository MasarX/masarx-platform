-- Upgrade hygiene follow-up: reject malformed explicit text dimensions.
-- Omitted legacy text dimensions remain valid, while non-finite values fail closed.

BEGIN;
SET LOCAL lock_timeout = '10s';
SET search_path TO public, extensions, pg_temp;

-- Keep every numeric consumer finite. PostgreSQL numeric accepts NaN and Infinity,
-- but JSONB cannot represent those values when they are later materialized as box data.
CREATE OR REPLACE FUNCTION public.__label_try_numeric(p_text TEXT)
RETURNS NUMERIC
LANGUAGE plpgsql
IMMUTABLE
AS $$
DECLARE
  v_value NUMERIC;
BEGIN
  IF p_text IS NULL OR btrim(p_text) = '' THEN
    RETURN NULL;
  END IF;

  BEGIN
    v_value := p_text::numeric;
  EXCEPTION WHEN OTHERS THEN
    RETURN NULL;
  END;

  IF v_value > '-Infinity'::numeric AND v_value < 'Infinity'::numeric THEN
    RETURN v_value;
  END IF;
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION public.validate_label_renderer_config(p_renderer_config JSONB)
RETURNS JSONB
LANGUAGE plpgsql
AS $$
DECLARE
  v_errors JSONB := '[]'::jsonb;
  v_page JSONB;
  v_blocks JSONB;
  v_page_w_pts NUMERIC;
  v_page_h_pts NUMERIC;
  v_has_page BOOLEAN := FALSE;
  blk JSONB;
  v_idx INT := 0;
  v_boxes JSONB := '[]'::jsonb;
  existing JSONB;
  bx NUMERIC;
  b_y NUMERIC;
  bw NUMERIC;
  bh NUMERIC;
  draw_x NUMERIC;
  draw_y NUMERIC;
  v_align TEXT;
  v_type TEXT;
  ex NUMERIC;
  ey NUMERIC;
  ew NUMERIC;
  eh NUMERIC;
  v_reserve_bottom NUMERIC := 0;
  v_field TEXT;
  v_invalid_box BOOLEAN;
  v_field_value NUMERIC;
BEGIN
  IF p_renderer_config IS NULL OR jsonb_typeof(p_renderer_config) <> 'object' THEN
    RETURN jsonb_build_array(jsonb_build_object('code','renderer_config_invalid','message','renderer_config must be an object'));
  END IF;

  v_page := p_renderer_config->'page';
  IF v_page IS NULL OR jsonb_typeof(v_page) <> 'object' THEN
    v_errors := v_errors || jsonb_build_object('code','page_missing','message','renderer_config.page missing');
  ELSE
    v_has_page := TRUE;

    -- Reject malformed page dimensions before attempting unit conversion. Null is
    -- treated as omitted so the existing inch/mm fallback remains compatible.
    FOR v_field IN SELECT unnest(ARRAY[
      'width_pt', 'height_pt', 'width_inch', 'height_inch',
      'width_mm', 'height_mm', 'margin_inch', 'margin_mm'
    ]::text[])
    LOOP
      IF v_page ? v_field AND jsonb_typeof(v_page->v_field) <> 'null' THEN
        v_field_value := CASE
          WHEN jsonb_typeof(v_page->v_field) IN ('number', 'string')
            THEN public.__label_try_numeric(v_page->>v_field)
          ELSE NULL
        END;
        IF v_field_value IS NULL THEN
          v_errors := v_errors || jsonb_build_object(
            'code', 'page_dimension_invalid',
            'message', format('page %s must be a finite numeric value', v_field),
            'field', v_field
          );
        END IF;
      END IF;
    END LOOP;

    -- Prefer explicit point dims, then fall back to inches/mm.
    v_page_w_pts := public.__label_try_numeric(v_page->>'width_pt');
    v_page_h_pts := public.__label_try_numeric(v_page->>'height_pt');
    IF v_page_w_pts IS NULL OR v_page_h_pts IS NULL THEN
      IF public.__label_try_numeric(v_page->>'width_inch') IS NOT NULL
         AND public.__label_try_numeric(v_page->>'height_inch') IS NOT NULL THEN
        v_page_w_pts := public.__label_try_numeric(v_page->>'width_inch') * 72;
        v_page_h_pts := public.__label_try_numeric(v_page->>'height_inch') * 72;
      ELSIF public.__label_try_numeric(v_page->>'width_mm') IS NOT NULL
            AND public.__label_try_numeric(v_page->>'height_mm') IS NOT NULL THEN
        v_page_w_pts := (public.__label_try_numeric(v_page->>'width_mm') / 25.4) * 72;
        v_page_h_pts := (public.__label_try_numeric(v_page->>'height_mm') / 25.4) * 72;
      END IF;
    END IF;

    IF v_page_w_pts IS NULL OR v_page_w_pts <= 0 THEN
      v_errors := v_errors || jsonb_build_object('code','page_width_invalid','message','page width invalid or missing');
    END IF;
    IF v_page_h_pts IS NULL OR v_page_h_pts <= 0 THEN
      v_errors := v_errors || jsonb_build_object('code','page_height_invalid','message','page height invalid or missing');
    END IF;
  END IF;

  v_blocks := p_renderer_config->'blocks';
  IF v_blocks IS NULL OR jsonb_typeof(v_blocks) <> 'array' THEN
    v_errors := v_errors || jsonb_build_object('code','blocks_missing','message','renderer_config.blocks missing');
    RETURN v_errors;
  END IF;

  FOR blk IN SELECT * FROM jsonb_array_elements(v_blocks)
  LOOP
    v_idx := v_idx + 1;
    v_type := lower(COALESCE(NULLIF(btrim(blk->>'type'), ''), ''));
    v_invalid_box := FALSE;

    -- Validate every numeric box field independently. In particular, max_width
    -- and max_height remain invalid even when width or height is also present.
    FOR v_field IN SELECT unnest(ARRAY[
      'x', 'y', 'width', 'height', 'max_width', 'max_height',
      'font_size', 'reserve_bottom', 'module_width'
    ]::text[])
    LOOP
      IF blk ? v_field AND jsonb_typeof(blk->v_field) <> 'null' THEN
        v_field_value := CASE
          WHEN jsonb_typeof(blk->v_field) IN ('number', 'string')
            THEN public.__label_try_numeric(blk->>v_field)
          ELSE NULL
        END;
        IF v_field_value IS NULL THEN
          v_invalid_box := TRUE;
          v_errors := v_errors || jsonb_build_object(
            'code', CASE
              WHEN v_field IN ('x', 'y') THEN 'block_coordinate_invalid'
              WHEN v_field = 'font_size' THEN 'font_size_invalid'
              WHEN v_field = 'reserve_bottom' THEN 'block_reserve_bottom_invalid'
              WHEN v_field = 'module_width' THEN 'block_module_width_invalid'
              ELSE 'block_dim_invalid'
            END,
            'message', format('block %s must be a finite numeric value', v_field),
            'block_index', v_idx,
            'block', blk
          );
        ELSIF v_field IN ('width', 'height', 'max_width', 'max_height')
              AND v_field_value <= 0 THEN
          v_invalid_box := TRUE;
          v_errors := v_errors || jsonb_build_object(
            'code', CASE
              WHEN v_field = 'font_size' THEN 'font_size_invalid'
              WHEN v_field = 'module_width' THEN 'block_module_width_invalid'
              ELSE 'block_dim_invalid'
            END,
            'message', format('block %s must be positive when provided', v_field),
            'block_index', v_idx,
            'block', blk
          );
        END IF;
      END IF;
    END LOOP;

    -- Invalid numeric boxes are recorded above and never reach arithmetic or
    -- jsonb_build_object with a non-finite numeric value.
    IF v_invalid_box THEN
      CONTINUE;
    END IF;

    -- Only validate overlap for collidable blocks (lines/rects are borders).
    IF v_type NOT IN ('text','barcode','image') THEN
      CONTINUE;
    END IF;

    bx := COALESCE(public.__label_try_numeric(blk->>'x'), 0);
    b_y := COALESCE(public.__label_try_numeric(blk->>'y'), 0);
    bw := COALESCE(public.__label_try_numeric(blk->>'width'), public.__label_try_numeric(blk->>'max_width'), 0);
    bh := COALESCE(public.__label_try_numeric(blk->>'height'), public.__label_try_numeric(blk->>'max_height'), 0);

    -- Width is optional for text in the legacy inline schema. Skip overlap
    -- validation when it is omitted, while barcode/image dimensions remain required.
    IF bw IS NULL OR bw <= 0 THEN
      IF v_type IN ('barcode','image') THEN
        v_errors := v_errors || jsonb_build_object('code','block_width_missing','message','block width/max_width must be > 0','block_index',v_idx,'block',blk);
      END IF;
      CONTINUE;
    END IF;

    IF (bh IS NULL OR bh <= 0) AND v_type = 'text' THEN
      bh := COALESCE(public.__label_try_numeric(blk->>'font_size'), 12) + 4;
    END IF;
    IF bh IS NULL OR bh <= 0 THEN
      v_errors := v_errors || jsonb_build_object('code','block_height_missing','message','block height/max_height must be > 0','block_index',v_idx,'block',blk);
      CONTINUE;
    END IF;

    v_align := lower(COALESCE(NULLIF(btrim(blk->>'align'), ''), 'left'));
    draw_x := bx;
    IF v_align = 'center' THEN
      draw_x := bx - (bw / 2);
    ELSIF v_align = 'right' THEN
      draw_x := bx - bw;
    END IF;
    draw_y := b_y;

    -- Barcodes reserve a bottom band for human-readable text; validate overlap against the bars region only.
    IF v_type = 'barcode' THEN
      v_reserve_bottom := COALESCE(public.__label_try_numeric(blk->>'reserve_bottom'), 0);
      IF v_reserve_bottom > 0 AND bh - v_reserve_bottom > 0 THEN
        draw_y := draw_y + v_reserve_bottom;
        bh := bh - v_reserve_bottom;
      END IF;
    END IF;

    IF v_has_page AND v_page_w_pts IS NOT NULL AND v_page_h_pts IS NOT NULL THEN
      IF draw_x < 0 OR draw_y < 0 THEN
        v_errors := v_errors || jsonb_build_object('code','block_out_of_bounds_top_left','message','block starts before page bounds','block_index',v_idx,'block',blk);
      END IF;
      IF (draw_x + bw) > v_page_w_pts OR (draw_y + bh) > v_page_h_pts THEN
        v_errors := v_errors || jsonb_build_object('code','block_out_of_bounds_bottom_right','message','block exceeds page bounds','block_index',v_idx,'block',blk);
      END IF;
    END IF;

    -- Overlap check: compare against prior collidable blocks.
    FOR existing IN SELECT * FROM jsonb_array_elements(v_boxes)
    LOOP
      ex := (existing->>'x')::numeric;
      ey := (existing->>'y')::numeric;
      ew := (existing->>'width')::numeric;
      eh := (existing->>'height')::numeric;

      IF NOT (
        (draw_x + bw) <= ex OR (ex + ew) <= draw_x OR (draw_y + bh) <= ey OR (ey + eh) <= draw_y
      ) THEN
        IF NOT public.__label_render_if_mutually_exclusive(blk, existing->'block') THEN
          v_errors := v_errors || jsonb_build_object(
            'code','blocks_overlap',
            'message','collidable blocks overlap',
            'block_index',v_idx,
            'other_block_index',(existing->>'block_index')::int,
            'block',blk,
            'other_block',existing->'block'
          );
        END IF;
      END IF;
    END LOOP;

    v_boxes := v_boxes || jsonb_build_array(jsonb_build_object(
      'block_index', v_idx,
      'type', v_type,
      'x', draw_x,
      'y', draw_y,
      'width', bw,
      'height', bh,
      'block', blk
    ));
  END LOOP;

  RETURN v_errors;
END;
$$;

-- Keep the text-only legacy omission exception fail closed for max dimensions too.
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
             NOT (e->'block' ? 'max_width')
             OR jsonb_typeof(e->'block'->'max_width') = 'null'
             OR (
               jsonb_typeof(e->'block'->'max_width') IN ('number', 'string')
               AND public.__label_try_numeric(e->'block'->>'max_width') > 0
               AND public.__label_try_numeric(e->'block'->>'max_width') < 'Infinity'::numeric
             )
           )
           AND (
             NOT (e->'block' ? 'max_height')
             OR jsonb_typeof(e->'block'->'max_height') = 'null'
             OR (
               jsonb_typeof(e->'block'->'max_height') IN ('number', 'string')
               AND public.__label_try_numeric(e->'block'->>'max_height') > 0
               AND public.__label_try_numeric(e->'block'->>'max_height') < 'Infinity'::numeric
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


-- Revalidate existing templates after bounds logic change.
DO $$
DECLARE
  r RECORD;
BEGIN
  FOR r IN
    SELECT id, organization_id
    FROM label_template_specs
  LOOP
    PERFORM public.validate_label_template(r.id, r.organization_id, NULL);
  END LOOP;
END;
$$;

COMMIT;
