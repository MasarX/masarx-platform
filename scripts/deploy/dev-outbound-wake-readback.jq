def timestamp:
  type == "string" and test("\\A[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\\.[0-9]{1,6})?\\+00:00\\z");

def nullable_timestamp: . == null or timestamp;

def status:
  IN("pending", "pending_edge", "in_progress", "in_progress_edge", "processing",
    "completed", "failed", "permanently_failed", "skipped", "cancelled");

def scheduler:
  type == "object" and keys == ["enabled", "interval_seconds", "last_run_at"]
  and (.enabled | type == "boolean")
  and (.interval_seconds | type == "number" and . > 0 and . == floor)
  and (.last_run_at | nullable_timestamp);

def job:
  type == "object" and keys == ["completed_at", "created_at", "has_lease", "lease_expires_at", "scheduled_at", "status"]
  and (.status | status) and (.has_lease | type == "boolean")
  and all(.created_at, .scheduled_at; timestamp)
  and all(.completed_at, .lease_expires_at; nullable_timestamp);

def transition:
  type == "object" and keys == ["created_at", "had_lease", "has_lease", "prior_scheduled_at", "prior_status", "status"]
  and all(.prior_status, .status; status)
  and all(.prior_scheduled_at, .created_at; timestamp)
  and all(.had_lease, .has_lease; type == "boolean");

select(length == 1) | .[0] |
select(type == "object" and keys == ["job", "matching_jobs", "observed_at", "scheduler", "transitions", "window_start"]
  and all(.observed_at, .window_start; timestamp)
  and (.scheduler | . == null or scheduler)
  and (.matching_jobs | IN(0, 1, 2))
  and (.transitions | type == "array" and length <= 50 and all(.[]; transition))
  and (if .matching_jobs == 1 then (.job | job) else .job == null and .transitions == [] end))
