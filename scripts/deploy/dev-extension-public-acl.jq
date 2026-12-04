def public_grant:
  type == "object" and keys == ["grantor", "privilege"]
  and (.grantor | IN("postgres", "supabase_admin", "other"))
  and (.privilege | IN("DELETE", "INSERT", "MAINTAIN", "REFERENCES", "SELECT",
    "TRIGGER", "TRUNCATE", "UPDATE", "USAGE"));

def relation:
  type == "object"
  and keys == ["anon_schema_usage", "authenticated_schema_usage", "present", "public_grants", "relation_name"]
  and (.present | type == "boolean")
  and (.public_grants | type == "array" and all(.[]; public_grant))
  and (if .present then
    all(.anon_schema_usage, .authenticated_schema_usage; type == "boolean")
  else
    .anon_schema_usage == null and .authenticated_schema_usage == null and .public_grants == []
  end);

select(length == 1) | .[0] |
select(type == "array" and all(.[]; relation) and (map(.relation_name) | sort == [
  "cron.job_run_details", "net._http_response", "net.http_request_queue", "net.http_request_queue_id_seq"
]))
