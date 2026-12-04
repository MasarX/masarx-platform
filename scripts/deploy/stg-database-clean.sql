-- Supabase's remote reset preserves cluster roles, Vault data and Storage.
DO $clean$
DECLARE
    role_name name;
    history_empty boolean;
BEGIN
    IF to_regclass('supabase_migrations.schema_migrations') IS NOT NULL THEN
        EXECUTE 'SELECT NOT EXISTS (SELECT FROM supabase_migrations.schema_migrations)' INTO history_empty;
        IF NOT history_empty THEN
            RAISE EXCEPTION 'staging migration history survived reset';
        END IF;
    END IF;
    IF EXISTS (SELECT FROM auth.users) THEN
        RAISE EXCEPTION 'staging users survived reset';
    END IF;
    IF EXISTS (SELECT FROM storage.objects) THEN
        RAISE EXCEPTION 'staging Storage objects must be removed through the Storage API';
    END IF;

    DELETE FROM vault.secrets;

    FOR role_name IN
        SELECT rolname FROM pg_roles WHERE rolname IN (
            'contactless_pod_intake', 'edge_api_caller_role', 'edge_api_gateway_role',
            'edge_label_renderer_role', 'edge_marketing_role', 'edge_renderer_gateway_role',
            'edge_webhook_role', 'geocoding_manual_role', 'geocoding_worker_role',
            'label_renderer_role', 'ui_rpc_executor'
        )
    LOOP
        EXECUTE format('DROP OWNED BY %I', role_name);
        EXECUTE format('DROP ROLE %I', role_name);
    END LOOP;
END;
$clean$;
