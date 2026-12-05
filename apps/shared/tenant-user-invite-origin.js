'use strict';

const isHttp = ({ protocol }) => protocol === 'http:' || protocol === 'https:';
const isDisposableHost = ({ hostname }) => ['127.0.0.1', 'localhost', '[::1]'].includes(hostname);

function readDisposableInviteCallback() {
  const { CI_INVITE_CALLBACK_ORIGIN, DEPLOY_ENV, GITHUB_ACTIONS, RUNNER_ENVIRONMENT } = process.env;
  if (!CI_INVITE_CALLBACK_ORIGIN || DEPLOY_ENV !== 'ci'
      || GITHUB_ACTIONS !== 'true' || RUNNER_ENVIRONMENT !== 'github-hosted') return null;

  const url = new URL(CI_INVITE_CALLBACK_ORIGIN);
  if (url.origin !== CI_INVITE_CALLBACK_ORIGIN || !isHttp(url) || !isDisposableHost(url)) {
    throw new Error('CI_INVITE_CALLBACK_ORIGIN must be a canonical HTTP(S) loopback origin');
  }
  return new URL('/auth/invite-confirm', url);
}

function readInviteConsoleBase() {
  const url = new URL(process.env.CONSOLE_BASE_URL || '');
  const disposableCallback = readDisposableInviteCallback();
  if (url.username || url.password) throw new Error('invite_callback_unavailable');

  if (disposableCallback) {
    const publicAuth = new URL(process.env.NEXT_PUBLIC_SUPABASE_URL || '');
    const internalAuth = new URL(process.env.SUPABASE_INTERNAL_URL?.trim() || publicAuth.href);
    if (url.origin !== disposableCallback.origin || ![publicAuth, internalAuth].every(
      (endpoint) => isHttp(endpoint) && isDisposableHost(endpoint),
    )) throw new Error('invite_callback_unavailable');
  } else if (url.protocol !== 'https:' || /^(localhost\.?$|127\.|\[?::1\]?$)/i.test(url.hostname)) {
    throw new Error('invite_callback_unavailable');
  }

  return { url, disposableCallback };
}

module.exports = { readDisposableInviteCallback, readInviteConsoleBase };
