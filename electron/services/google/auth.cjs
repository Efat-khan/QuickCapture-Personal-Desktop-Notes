// "Sign in with Google" for a desktop app: the system browser, PKCE and a loopback redirect.
// https://developers.google.com/identity/protocols/oauth2/native-app
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');

const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const REVOKE_URL = 'https://oauth2.googleapis.com/revoke';
const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.appdata';
const SCOPES = ['openid', 'email', DRIVE_SCOPE];
const SIGN_IN_TIMEOUT_MS = 5 * 60_000;

/** Reads the JSON file downloaded from Google Cloud for a "Desktop app" client, or null. */
function readClientConfig(file) {
  try {
    const { client_id: clientId, client_secret: clientSecret } = JSON.parse(fs.readFileSync(file, 'utf8')).installed;
    return clientId && clientSecret && !clientId.startsWith('YOUR_') ? { clientId, clientSecret } : null;
  } catch {
    return null;
  }
}

const page = (message) =>
  `<!doctype html><meta charset="utf-8"><title>QuickCapture</title>` +
  `<body style="font:16px system-ui;text-align:center;margin-top:20vh"><p>${message}</p>`;

/** The email in an ID token. It arrives directly from Google over TLS, so the signature isn't checked. */
function emailFrom(idToken) {
  return JSON.parse(Buffer.from(idToken.split('.')[1], 'base64url').toString('utf8')).email;
}

/**
 * `tokenFile` keeps the refresh token, encrypted by the operating system through `safeStorage`.
 * Tokens stay in this process and are never given to the UI.
 */
function createAuth({ clientConfig, tokenFile, safeStorage, openExternal, fetch }) {
  let account = null; // { refreshToken, email }, or null when signed out
  let access = null; // { token, expiresAt }
  let cancelPending = null;

  async function store(value) {
    fs.writeFileSync(tokenFile, await safeStorage.encryptStringAsync(JSON.stringify(value)));
  }

  // Decrypting is asynchronous, so the stored account is read once, up front.
  const ready = (async () => {
    if (!fs.existsSync(tokenFile)) return;
    try {
      const { result, shouldReEncrypt } = await safeStorage.decryptStringAsync(fs.readFileSync(tokenFile));
      account = JSON.parse(result);
      if (shouldReEncrypt) await store(account);
    } catch (error) {
      console.error('Could not read the stored Google sign-in', error);
    }
  })();

  /** Keeps the account returned by signIn(). */
  async function save(signedIn) {
    await ready;
    if (!(await safeStorage.isAsyncEncryptionAvailable())) throw new Error('This computer cannot store the sign-in securely');
    const { refreshToken, email } = signedIn;
    await store({ refreshToken, email });
    account = { refreshToken, email };
    access = { token: signedIn.accessToken, expiresAt: signedIn.expiresAt };
  }

  async function tokenRequest(params) {
    const response = await fetch(TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: clientConfig.clientId,
        client_secret: clientConfig.clientSecret,
        ...params,
      }).toString(),
      signal: AbortSignal.timeout(30_000),
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) {
      const error = new Error(body.error_description || body.error || `Google sign-in error ${response.status}`);
      error.code = body.error;
      throw error;
    }
    return body;
  }

  /** Waits for the browser to come back to a local page with the authorization code. */
  function waitForCode(challenge, state) {
    return new Promise((resolve, reject) => {
      let redirectUri;
      const server = http.createServer((request, response) => {
        const url = new URL(request.url, redirectUri);
        // Ignore anything that isn't the answer to this sign-in (e.g. a favicon request).
        if (url.pathname !== '/' || url.searchParams.get('state') !== state) {
          response.writeHead(404).end();
          return;
        }
        const code = url.searchParams.get('code');
        response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', Connection: 'close' });
        response.end(page(code ? 'Signed in. You can close this tab and return to QuickCapture.' : 'Sign-in was cancelled.'));
        if (code) finish(null, { code, redirectUri });
        else finish(new Error('Sign-in was cancelled'));
      });

      const timer = setTimeout(() => finish(new Error('Sign-in timed out. Try again.')), SIGN_IN_TIMEOUT_MS);

      function finish(error, result) {
        clearTimeout(timer);
        cancelPending = null;
        server.close();
        if (error) reject(error);
        else resolve(result);
      }

      cancelPending = () => finish(new Error('Sign-in was cancelled'));
      server.on('error', finish);
      server.listen(0, '127.0.0.1', () => {
        redirectUri = `http://127.0.0.1:${server.address().port}`;
        const url = new URL(AUTH_URL);
        url.search = new URLSearchParams({
          client_id: clientConfig.clientId,
          redirect_uri: redirectUri,
          response_type: 'code',
          scope: SCOPES.join(' '),
          code_challenge: challenge,
          code_challenge_method: 'S256',
          state,
          access_type: 'offline',
          prompt: 'consent', // makes Google return a refresh token every time
        }).toString();
        Promise.resolve(openExternal(url.toString())).catch(finish);
      });
    });
  }

  /** Opens the browser and returns the chosen account. Nothing is stored until save(). */
  async function signIn() {
    if (!clientConfig) throw new Error('Google sync is not configured in this copy of QuickCapture');
    cancelPending?.();

    const verifier = crypto.randomBytes(48).toString('base64url');
    const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
    const state = crypto.randomBytes(16).toString('base64url');
    const { code, redirectUri } = await waitForCode(challenge, state);
    const tokens = await tokenRequest({
      grant_type: 'authorization_code',
      code,
      code_verifier: verifier,
      redirect_uri: redirectUri,
    });

    // The consent page lets people untick individual permissions.
    if (!tokens.scope?.split(' ').includes(DRIVE_SCOPE)) {
      throw new Error('Drive access was not allowed. Sign in again and tick the Google Drive box.');
    }
    return {
      email: emailFrom(tokens.id_token),
      refreshToken: tokens.refresh_token,
      accessToken: tokens.access_token,
      expiresAt: Date.now() + (tokens.expires_in - 60) * 1000,
    };
  }

  async function getAccessToken(force = false) {
    await ready;
    if (!account) throw new Error('Not signed in');
    if (!force && access && Date.now() < access.expiresAt) return access.token;
    const tokens = await tokenRequest({ grant_type: 'refresh_token', refresh_token: account.refreshToken });
    access = { token: tokens.access_token, expiresAt: Date.now() + (tokens.expires_in - 60) * 1000 };
    return access.token;
  }

  async function revoke(refreshToken) {
    await fetch(`${REVOKE_URL}?token=${encodeURIComponent(refreshToken)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      signal: AbortSignal.timeout(10_000),
    });
  }

  async function signOut() {
    await ready;
    const current = account;
    account = null;
    access = null;
    fs.rmSync(tokenFile, { force: true });
    // Best effort: signing out must work offline too.
    if (current) await revoke(current.refreshToken).catch(() => {});
  }

  return {
    ready,
    isConfigured: () => Boolean(clientConfig),
    getEmail: () => account?.email ?? null,
    signIn,
    cancelSignIn: () => cancelPending?.(),
    save,
    revoke,
    signOut,
    getAccessToken,
  };
}

module.exports = { createAuth, readClientConfig };
