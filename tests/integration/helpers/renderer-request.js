async function signedRendererHeaders(url, env = process.env) {
  const { authorizeRendererSend } = await import('../../../supabase/functions/api-caller/renderer-auth.mjs');
  const endpoint = new URL(url);
  const allowLocalHttp = ['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname);
  const request = await authorizeRendererSend(
    { url },
    url,
    env.LABEL_RENDERER_SIGNING_KEY,
    env.LABEL_RENDERER_GATEWAY_JWT,
    allowLocalHttp,
  );
  return { ...request.headers, apikey: env.SUPABASE_ANON_KEY };
}

module.exports = { signedRendererHeaders };
