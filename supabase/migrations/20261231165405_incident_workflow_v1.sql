-- All operator writes must include the corresponding immutable timeline entry.
BEGIN;
SET LOCAL lock_timeout = '10s';
REVOKE INSERT, UPDATE ON public.incidents, public.postmortems FROM authenticated;

CREATE UNIQUE INDEX incident_timeline_request_idx ON public.incident_timeline
  (organization_id, actor_user_id, (metadata->>'workflow_request'))
  WHERE metadata->>'workflow_request' IS NOT NULL;

CREATE FUNCTION api.record_incident_v1(
  p_action text, p_request_id uuid, p_incident_id uuid DEFAULT NULL, p_alert_id uuid DEFAULT NULL,
  p_summary text DEFAULT NULL, p_root_cause text DEFAULT NULL, p_corrective_action text DEFAULT NULL,
  p_revision timestamptz DEFAULT NULL
) RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  org uuid := public.alert_access_v1(true);
  actor uuid := auth.uid();
  target uuid := p_incident_id;
  prior public.incident_timeline%ROWTYPE;
  report public.postmortems%ROWTYPE;
  source_title text;
  source_severity text;
  linked uuid;
  phase text;
  detail text := nullif(btrim(p_summary, E' \t\r\n'), '');
  cause text := nullif(btrim(p_root_cause, E' \t\r\n'), '');
  follow_up text := nullif(btrim(p_corrective_action, E' \t\r\n'), '');
  fingerprint text;
  stamp timestamptz;
BEGIN
  IF actor IS NULL OR org IS NULL THEN
    RAISE EXCEPTION 'Tenant alert write access required' USING ERRCODE = '42501';
  END IF;
  IF p_request_id IS NULL OR p_action IS NULL OR
     p_action NOT IN ('open','link','note','investigating','mitigated','resolved','draft','published')
     OR (p_action = 'open') <> (target IS NULL)
     OR (p_action IN ('open','link')) <> (p_alert_id IS NOT NULL)
     OR (p_action IN ('note','investigating','mitigated','resolved','draft')) <> (detail IS NOT NULL)
     OR (p_action <> 'draft' AND (p_root_cause IS NOT NULL OR p_corrective_action IS NOT NULL))
     OR (p_action NOT IN ('draft','published') AND p_revision IS NOT NULL)
     OR greatest(length(p_summary),length(p_root_cause),length(p_corrective_action)) > 2000 THEN
    RAISE EXCEPTION 'Invalid incident command' USING ERRCODE = '22023';
  END IF;

  -- Serialize retries and reject reusing a request key for a different update.
  fingerprint := encode(sha256(convert_to(jsonb_build_array(p_action,target,p_alert_id,detail,cause,
    follow_up,extract(epoch FROM p_revision))::text,'UTF8')), 'hex');
  PERFORM pg_advisory_xact_lock(hashtextextended(actor::text || p_request_id::text, 0));
  SELECT * INTO prior FROM public.incident_timeline WHERE organization_id = org
    AND actor_user_id = actor AND metadata->>'workflow_request' = p_request_id::text;
  IF FOUND THEN
    IF prior.metadata->>'fingerprint' IS DISTINCT FROM fingerprint THEN
      RAISE EXCEPTION 'Request already used' USING ERRCODE = '22023';
    END IF;
    RETURN prior.incident_id;
  END IF;

  -- Both entry points lock the real source before checking for an existing link.
  IF p_alert_id IS NOT NULL THEN
    SELECT left(coalesce(nullif(btrim(message),''),alert_type),200), severity
      INTO source_title, source_severity FROM public.ops_alerts
      WHERE organization_id = org AND id = p_alert_id ORDER BY created_at DESC LIMIT 1 FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Alert unavailable' USING ERRCODE = '23503'; END IF;
    SELECT incident_id INTO linked FROM public.alert_incident_links
      WHERE organization_id = org AND ops_alert_id = p_alert_id ORDER BY linked_at DESC, id LIMIT 1;
    IF FOUND THEN
      IF target IS NOT NULL AND target <> linked THEN
        RAISE EXCEPTION 'Alert already linked' USING ERRCODE = '23505';
      END IF;
      RETURN linked;
    END IF;
    detail := source_title;
  END IF;

  IF p_action = 'open' THEN
    INSERT INTO public.incidents(organization_id, incident_key, title, severity, owner_user_id)
      VALUES (org, 'INC-' || upper(left(replace(gen_random_uuid()::text,'-',''),16)), detail, source_severity, actor)
      RETURNING id INTO target;
  ELSE
    SELECT status INTO phase FROM public.incidents WHERE organization_id = org AND id = target FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Incident unavailable' USING ERRCODE = '23503'; END IF;
    IF NOT (CASE phase
      WHEN 'open' THEN p_action IN ('note','link','investigating')
      WHEN 'investigating' THEN p_action IN ('note','link','mitigated')
      WHEN 'mitigated' THEN p_action IN ('note','link','resolved')
      WHEN 'resolved' THEN p_action IN ('draft','published')
      ELSE false END) THEN
      RAISE EXCEPTION 'Invalid incident transition' USING ERRCODE = '22023';
    END IF;
  END IF;

  stamp := clock_timestamp();
  IF p_alert_id IS NOT NULL THEN
    INSERT INTO public.alert_incident_links(organization_id, incident_id, ops_alert_id, linked_by)
      VALUES (org, target, p_alert_id, actor);
  ELSIF p_action IN ('draft','published') THEN
    SELECT * INTO report FROM public.postmortems WHERE organization_id = org AND incident_id = target FOR UPDATE;
    IF report.status = 'published' OR report.updated_at IS DISTINCT FROM p_revision THEN
      RAISE EXCEPTION 'Postmortem changed' USING ERRCODE = '40001';
    END IF;
    IF p_action = 'draft' THEN
      INSERT INTO public.postmortems(organization_id, incident_id, summary, root_cause, corrective_actions, owner_user_id)
        VALUES (org,target,detail,cause,CASE WHEN follow_up IS NULL THEN '[]'::jsonb
          ELSE to_jsonb(string_to_array(follow_up, E'\n')) END,actor)
        ON CONFLICT (incident_id) DO UPDATE SET status = 'draft', summary = excluded.summary,
          root_cause = excluded.root_cause, corrective_actions = excluded.corrective_actions, updated_at = stamp;
    ELSE
      IF report.id IS NULL OR nullif(btrim(report.summary),'') IS NULL OR nullif(btrim(report.root_cause),'') IS NULL
         OR jsonb_typeof(report.corrective_actions->0) IS DISTINCT FROM 'string'
         OR nullif(btrim(report.corrective_actions->>0),'') IS NULL THEN
        RAISE EXCEPTION 'Complete the draft first' USING ERRCODE = '22023';
      END IF;
      UPDATE public.postmortems SET status = 'published', published_at = stamp, updated_at = stamp
        WHERE organization_id = org AND incident_id = target;
      detail := report.summary;
    END IF;
  END IF;

  IF p_action IN ('investigating','mitigated','resolved','published') THEN
    UPDATE public.incidents SET status = CASE WHEN p_action = 'published' THEN 'closed' ELSE p_action END,
      mitigated_at = CASE WHEN p_action = 'mitigated' THEN stamp ELSE mitigated_at END,
      resolved_at = CASE WHEN p_action = 'resolved' THEN stamp ELSE resolved_at END, updated_at = stamp
      WHERE organization_id = org AND id = target;
  END IF;
  INSERT INTO public.incident_timeline(organization_id, incident_id, event_type, summary, actor_user_id, occurred_at, metadata)
    VALUES (org,target,p_action,detail,actor,stamp,jsonb_build_object('workflow_request',p_request_id,
      'fingerprint',fingerprint,'ops_alert_id',p_alert_id));
  RETURN target;
END $$;
REVOKE ALL ON FUNCTION api.record_incident_v1(text,uuid,uuid,uuid,text,text,text,timestamptz)
  FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION api.record_incident_v1(text,uuid,uuid,uuid,text,text,text,timestamptz) TO authenticated;
COMMIT;
