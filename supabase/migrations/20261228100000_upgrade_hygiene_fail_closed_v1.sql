-- Upgrade hygiene v1
-- Pin in-flight workflow runs to the template definition they were created with and
-- invalidate cached label validation whenever the validation rules or source change.
-- This is an expand-only migration. Existing active runs and validations are held
-- until they are explicitly re-evaluated by the normal runtime path.

BEGIN;
SET LOCAL lock_timeout = '10s';
SET search_path TO public, extensions, pg_temp;

-- -----------------------------------------------------------------------------
-- Workflow run freshness
-- -----------------------------------------------------------------------------
ALTER TABLE public.workflow_runs
  ADD COLUMN IF NOT EXISTS workflow_template_steps_checksum TEXT;

CREATE OR REPLACE FUNCTION public.workflow_run_pin_template_checksum_v1()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO public, pg_temp
AS $$
BEGIN
  IF NEW.workflow_template_steps_checksum IS NULL THEN
    SELECT steps_checksum
      INTO NEW.workflow_template_steps_checksum
      FROM public.workflow_templates
     WHERE id = NEW.workflow_template_id;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_workflow_run_pin_template_checksum_v1
  BEFORE INSERT ON public.workflow_runs
  FOR EACH ROW
  EXECUTE FUNCTION public.workflow_run_pin_template_checksum_v1();

CREATE OR REPLACE FUNCTION public.workflow_run_template_is_stale_v1(p_run public.workflow_runs)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SET search_path TO public, pg_temp
AS $$
  SELECT p_run.workflow_status NOT IN ('completed', 'failed', 'cancelled')
     AND (
       p_run.workflow_template_steps_checksum IS NULL
       OR NOT EXISTS (
         SELECT 1
           FROM public.workflow_templates wt
          WHERE wt.id = p_run.workflow_template_id
            AND wt.version = p_run.workflow_template_version
            AND wt.steps_checksum IS NOT DISTINCT FROM p_run.workflow_template_steps_checksum
       )
     )
$$;

COMMENT ON FUNCTION public.workflow_run_template_is_stale_v1(public.workflow_runs)
  IS 'Fail-closed freshness check for non-terminal workflow runs against the pinned template version and steps checksum.';

CREATE OR REPLACE FUNCTION public.guard_workflow_run_step_freshness_v1()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO public, pg_temp
AS $$
DECLARE
  v_run public.workflow_runs%ROWTYPE;
BEGIN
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

CREATE TRIGGER trg_workflow_run_step_freshness_v1
  BEFORE INSERT OR UPDATE OF step_status ON public.workflow_run_steps
  FOR EACH ROW
  WHEN (NEW.step_status IS DISTINCT FROM 'pending')
  EXECUTE FUNCTION public.guard_workflow_run_step_freshness_v1();

REVOKE ALL ON FUNCTION public.workflow_run_template_is_stale_v1(public.workflow_runs) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.workflow_run_pin_template_checksum_v1() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.guard_workflow_run_step_freshness_v1() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.workflow_run_template_is_stale_v1(public.workflow_runs) TO service_role;

-- -----------------------------------------------------------------------------
-- Label validation cache freshness
-- -----------------------------------------------------------------------------
ALTER TABLE public.label_template_validation
  ADD COLUMN IF NOT EXISTS validation_rule_version TEXT NOT NULL DEFAULT '20261228100000-v1';

-- Results produced by an older validator are not evidence for this validator.
UPDATE public.label_template_validation
   SET validation_status = 'pending',
       validated_at = NULL,
       validation_errors = '[]'::jsonb,
       validation_rule_version = '20261228100000-v1'
 WHERE validation_status = 'passed'
    OR validation_rule_version IS DISTINCT FROM '20261228100000-v1';

CREATE OR REPLACE FUNCTION public.invalidate_label_template_validation_v1()
RETURNS trigger
LANGUAGE plpgsql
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

CREATE TRIGGER trg_label_template_specs_invalidate_validation_v1
  AFTER UPDATE OF renderer_config ON public.label_template_specs
  FOR EACH ROW
  EXECUTE FUNCTION public.invalidate_label_template_validation_v1();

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

  IF NOT FOUND OR v_rule_version IS DISTINCT FROM '20261228100000-v1' THEN
    -- Re-evaluate an old cache on first use. A validator failure still fails closed below.
    PERFORM public.validate_label_template(p_template_id, p_organization_id, NULL);
    SELECT validation_status, validation_errors, validation_rule_version
      INTO v_status, v_errors, v_rule_version
      FROM public.label_template_validation
     WHERE template_id = p_template_id
       AND organization_id = p_organization_id;
  END IF;

  IF v_rule_version IS DISTINCT FROM '20261228100000-v1' OR v_status IS DISTINCT FROM 'passed' THEN
    IF v_status = 'failed' AND jsonb_typeof(COALESCE(v_errors, '[]'::jsonb)) = 'array' THEN
      SELECT NOT EXISTS (
        SELECT 1
          FROM jsonb_array_elements(COALESCE(v_errors, '[]'::jsonb)) AS e
         WHERE NOT (e->>'code' = 'block_dim_invalid'
           AND lower(COALESCE(e->'block'->>'type', '')) = 'text')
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
  IS 'Publish gate requiring a passed result from the current validation rule version.';

REVOKE ALL ON FUNCTION public.invalidate_label_template_validation_v1() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.invalidate_label_template_validation_v1() TO service_role;

-- -----------------------------------------------------------------------------
-- Targeted, auto-clearing upgrade notices. The query is tenant-scoped and only
-- returns records that are currently blocked by the freshness checks above.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.list_upgrade_notices_v1(p_limit INTEGER DEFAULT 50)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, pg_temp
AS $$
DECLARE
  v_org UUID := public.current_user_org_id();
  v_limit INTEGER := LEAST(GREATEST(COALESCE(p_limit, 50), 1), 100);
  v_workflows JSONB;
  v_templates JSONB;
BEGIN
  IF v_org IS NULL THEN
    RETURN jsonb_build_object('workflow_runs', jsonb_build_object('count', 0, 'records', '[]'::jsonb),
                              'label_templates', jsonb_build_object('count', 0, 'records', '[]'::jsonb));
  END IF;

  SELECT COALESCE(jsonb_agg(jsonb_build_object(
      'id', wr.id, 'template_id', wr.workflow_template_id,
      'reason', 'workflow_template_changed'
    ) ORDER BY wr.updated_at DESC), '[]'::jsonb)
    INTO v_workflows
    FROM (
      SELECT wr.*
        FROM public.workflow_runs wr
       WHERE wr.context->>'organization_id' = v_org::text
         AND public.workflow_run_template_is_stale_v1(wr)
       ORDER BY wr.updated_at DESC
       LIMIT v_limit
    ) wr;

  SELECT COALESCE(jsonb_agg(jsonb_build_object(
      'id', v.template_id, 'reason', 'label_template_validation_required'
    ) ORDER BY v.created_at DESC), '[]'::jsonb)
    INTO v_templates
    FROM (
      SELECT v.*
        FROM public.label_template_validation v
       WHERE v.organization_id = v_org
         AND (v.validation_status IS DISTINCT FROM 'passed'
           OR v.validation_rule_version IS DISTINCT FROM '20261228100000-v1')
       ORDER BY v.created_at DESC
       LIMIT v_limit
    ) v;

  RETURN jsonb_build_object(
    'workflow_runs', jsonb_build_object('count', jsonb_array_length(v_workflows), 'records', v_workflows),
    'label_templates', jsonb_build_object('count', jsonb_array_length(v_templates), 'records', v_templates)
  );
END;
$$;

REVOKE ALL ON FUNCTION public.list_upgrade_notices_v1(INTEGER) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.list_upgrade_notices_v1(INTEGER) TO authenticated, service_role;

COMMIT;
