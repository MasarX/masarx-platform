/** Client API keys start with mxk_. Tokens that MasarX staff issue do not. */
export const isClientApiKey = (token) => /^mxk_[0-9a-f]{64}$/.test(token ?? "");

/** An address ends up in logs and history, so a client API key is accepted only from a header. */
export const isClientApiKeyInAddress = (token, headers) => {
  if (!isClientApiKey(token)) return false;
  const bearer = /^bearer\s+(\S+)\s*$/i.exec(headers.get("authorization") ?? "")?.[1];
  return headers.get("x-webhook-token")?.trim() !== token && bearer !== token;
};

/** Answers the database already holds. "respond" is the reply to a client API key; no provider is called for it. */
export const isImmediateAction = (action) => ["error", "accepted_async", "respond"].includes(action);
