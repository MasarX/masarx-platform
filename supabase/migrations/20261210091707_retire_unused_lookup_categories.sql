DO $$
DECLARE
  v_definition record;
BEGIN
  -- Lock each definition before checking its values. The foreign key takes a
  -- conflicting key-share lock, so an insert cannot slip past the cascade guard.
  FOR v_definition IN
    SELECT id, category
    FROM public.lookup_definitions
    WHERE category IN ('address_component', 'address_type', 'incident_type')
    ORDER BY category
    FOR UPDATE
  LOOP
    IF EXISTS (
      SELECT 1
      FROM public.lookup_values
      WHERE lookup_definition_id = v_definition.id
    ) THEN
      RAISE NOTICE 'Keeping lookup category % because it has values', v_definition.category;
    ELSE
      DELETE FROM public.lookup_definitions WHERE id = v_definition.id;
    END IF;
  END LOOP;
END;
$$;
