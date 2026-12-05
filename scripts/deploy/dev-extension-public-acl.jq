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

def schema_role:
  IN("postgres", "supabase_admin", "anon", "authenticated", "service_role", "other");

def usage_grant:
  type == "object"
  and keys == ["grantee", "grantor", "is_grantable", "migration_role_can_set_grantor",
    "migration_role_is_grantor_member"]
  and (.grantee | IN("PUBLIC", "anon", "authenticated", "service_role", "other"))
  and (.grantor | schema_role)
  and all(.is_grantable, .migration_role_can_set_grantor, .migration_role_is_grantor_member; type == "boolean");

def schema:
  type == "object"
  and keys == ["migration_role_is_owner", "migration_role_is_owner_member", "migration_role_usage_grant_option",
    "owner", "schema_name", "usage_grants"]
  and (if .owner == null then
    all(.migration_role_is_owner, .migration_role_is_owner_member, .migration_role_usage_grant_option; . == null)
    and .usage_grants == []
  else
    (.owner | schema_role)
    and all(.migration_role_is_owner, .migration_role_is_owner_member, .migration_role_usage_grant_option; type == "boolean")
    and (.usage_grants | type == "array" and all(.[]; usage_grant))
  end);

def extension:
  type == "object" and keys == ["extension_name", "version"]
  and (.version | . == null or (type == "string" and test("\\A[0-9]+(\\.[0-9]+)+\\z")));

def net_routine:
  type == "object" and keys == ["anon_execute", "authenticated_execute", "prosecdef", "routine_name"]
  and (.routine_name | type == "string" and test("\\A[A-Za-z_][A-Za-z_0-9$]{0,62}\\z"))
  and all(.anon_execute, .authenticated_execute, .prosecdef; type == "boolean");

# Emit the relation array first for existing consumers, after validating both output lines.
select(length == 1) | .[0] |
select(type == "object" and keys == ["extensions", "net_routines", "relations", "schemas"]
  and (.relations | type == "array" and all(.[]; relation) and (map(.relation_name) | sort == [
    "cron.job_run_details", "net._http_response", "net.http_request_queue", "net.http_request_queue_id_seq"
  ]))
  and (.schemas | type == "array" and all(.[]; schema) and (map(.schema_name) | sort == ["cron", "net"]))
  and (.extensions | type == "array" and all(.[]; extension) and (map(.extension_name) | sort == ["pg_cron", "pg_net"]))
  and (.net_routines | type == "array" and all(.[]; net_routine)))
| .relations, del(.relations)
