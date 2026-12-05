export const inviteCallbackRefusalCases = [
  ["CI_INVITE_CALLBACK_ORIGIN", undefined],
  ["CI_INVITE_CALLBACK_ORIGIN", "http://127.0.0.1:5176"],
  ["CI_INVITE_CALLBACK_ORIGIN", "http://localhost.example.test"],
  ["DEPLOY_ENV", "dev"],
  ["DEPLOY_ENV", "stg"],
  ["DEPLOY_ENV", "prod"],
  ["DEPLOY_ENV", undefined],
  ["RUNNER_ENVIRONMENT", "unknown"],
  ["NEXT_PUBLIC_SUPABASE_URL", "https://auth.example.test"],
  ["SUPABASE_INTERNAL_URL", "https://auth.example.test"],
  ["GITHUB_ACTIONS", undefined],
] as const;
