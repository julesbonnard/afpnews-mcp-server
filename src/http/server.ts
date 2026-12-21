import { Hono, type Context } from 'hono';
import { originValidation } from '@modelcontextprotocol/hono';
import {
  createMcpHandler,
  requireBearerAuth,
  oauthMetadataResponse,
  getOAuthProtectedResourceMetadataUrl,
  checkResourceAllowed,
  localhostAllowedOrigins,
  OAuthError,
  OAuthErrorCode,
  type OAuthTokenVerifier,
  type OAuthMetadata,
  type AuthMetadataOptions,
  type McpRequestContext,
  type McpServer,
} from '@modelcontextprotocol/server';
import { buildServer, type AfpAuthToken } from '../mcp-server.js';
import {
  deriveKey,
  sha256Base64Url,
  encryptAfpToken,
  decryptAfpToken,
  encryptAfpRefreshToken,
  decryptAfpRefreshToken,
  encryptAuthCode,
  decryptAuthCode,
} from './tokens.js';
import { buildLoginPage } from './login-page.js';
import { buildAllowedUris, isAllowedRedirectUri, generateNonce } from './security.js';
import { ApiCore } from 'afpnews-api';

export { buildServer };

export type HttpConfig = {
  apiKey: string;
  afpBaseUrl: string | undefined;
  jwtSecret: string;
  serverUrl: string;
  port: number;
  allowedUris: string[];
};

/** What a host app attaches to each access token (e.g. its own backend session). Sealed: MCP clients never see it. */
export type HostSession = { data: Record<string, string>; expiresAt: number };

export type HttpAppConfig = Pick<HttpConfig, 'jwtSecret' | 'serverUrl' | 'allowedUris'> & {
  /** A fresh, signed-out AFP client. */
  afpClient: () => ApiCore;
  /** Checked once AFP has accepted the user, at sign-in and at each renewal. */
  isAllowed?: (username: string) => Promise<boolean>;
  /** Called every time an access token is issued, i.e. at sign-in and at each renewal. */
  openSession?: (username: string) => Promise<HostSession>;
  /** `apicore` is signed in as the user. Defaults to buildServer. */
  createServer?: (apicore: ApiCore, session: Record<string, string>) => McpServer;
  /** Accept Microsoft Power Platform redirect URIs, which are specific to each connector. */
  allowPowerPlatform?: boolean;
};

function assertStrongSecret(secret: string | undefined): asserts secret is string {
  if (!secret || secret.length < 32) throw new Error('JWT_SECRET must be at least 32 characters');
}

function defaultAppConfig({ apiKey, afpBaseUrl, ...config }: HttpConfig): HttpAppConfig {
  return {
    ...config,
    afpClient: () => new ApiCore({ baseUrl: afpBaseUrl, apiKey }),
    allowPowerPlatform: true,
  };
}

export function resolveHttpConfig(env: Record<string, string | undefined> = process.env): HttpConfig {
  const apiKey = env.APICORE_API_KEY?.trim();
  if (!apiKey) throw new Error('APICORE_API_KEY environment variable is required');

  const jwtSecret = env.JWT_SECRET;
  assertStrongSecret(jwtSecret);

  const serverUrl = env.MCP_SERVER_URL?.replace(/\/$/, '');
  if (!serverUrl) throw new Error('MCP_SERVER_URL is required in HTTP mode (e.g. https://news-mcp.example.com)');

  const port = parseInt(env.PORT || '3000', 10);
  if (isNaN(port) || port <= 0) throw new Error('PORT must be a positive integer');

  const afpBaseUrl = env.APICORE_BASE_URL?.trim();
  if (!afpBaseUrl) throw new Error('APICORE_BASE_URL environment variable is required');

  const allowedUris = buildAllowedUris(env);

  return { apiKey, afpBaseUrl, jwtSecret, serverUrl, port, allowedUris };
}

export async function createHttpApp(config: HttpConfig | HttpAppConfig) {
  const {
    jwtSecret,
    serverUrl,
    allowedUris,
    afpClient,
    isAllowed = async () => true,
    openSession,
    createServer = buildServer,
    allowPowerPlatform = false,
  } = 'afpClient' in config ? config : defaultAppConfig(config);

  assertStrongSecret(jwtSecret);

  console.debug(`Allowed redirect URIs: localhost/* + ${allowedUris.filter(u => !u.includes('localhost')).join(', ')}`);

  const accessKey = await deriveKey(jwtSecret, 'access-token');
  const refreshKey = await deriveKey(jwtSecret, 'refresh-token');
  const authCodeKey = await deriveKey(jwtSecret, 'auth-code');

  // The `/mcp` endpoint is this server's only protected resource (RFC 8707 /
  // RFC 9728) — every issued token is bound to it via the `aud` claim.
  const resourceUrl = new URL(`${serverUrl}/mcp`);
  const protectedResourceMetadataUrl = getOAuthProtectedResourceMetadataUrl(resourceUrl);

  const oauthMetadata: OAuthMetadata = {
    issuer: serverUrl,
    authorization_endpoint: `${serverUrl}/oauth/authorize`,
    token_endpoint: `${serverUrl}/oauth/token`,
    registration_endpoint: `${serverUrl}/oauth/register`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
  };
  const authMetadataOptions: AuthMetadataOptions = {
    oauthMetadata,
    resourceServerUrl: resourceUrl,
    resourceName: 'AFP News MCP',
  };

  const mintTokenResponse = async (afpToken: AfpAuthToken, username: string) => {
    const session = await openSession?.(username);
    const expires = Math.min(afpToken.tokenExpires, session?.expiresAt ?? Infinity);
    const accessToken = await encryptAfpToken(accessKey, {
      at: afpToken.accessToken,
      rt: afpToken.refreshToken,
      exp: expires,
      u: username,
      aud: resourceUrl.toString(),
      session: session?.data,
    });
    const refreshToken = await encryptAfpRefreshToken(refreshKey, afpToken.refreshToken, username);
    const expiresIn = Math.max(60, Math.floor((expires - Date.now()) / 1000));
    return { access_token: accessToken, token_type: 'bearer', expires_in: expiresIn, refresh_token: refreshToken };
  };

  const verifier: OAuthTokenVerifier = {
    async verifyAccessToken(token) {
      const payload = await decryptAfpToken(accessKey, token).catch(() => null);
      if (!payload) throw new OAuthError(OAuthErrorCode.InvalidToken, 'Invalid or expired token');
      if (!payload.aud || !checkResourceAllowed({ requestedResource: payload.aud, configuredResource: resourceUrl })) {
        throw new OAuthError(OAuthErrorCode.InvalidToken, 'Token was not issued for this resource');
      }
      return {
        token,
        clientId: payload.u,
        scopes: [],
        expiresAt: Math.floor(payload.exp / 1000),
        resource: resourceUrl,
        extra: { accessToken: payload.at, refreshToken: payload.rt, session: payload.session ?? {} },
      };
    },
  };
  const authGate = requireBearerAuth({ verifier, resourceMetadataUrl: protectedResourceMetadataUrl });
  const mcpOriginHostnames = [resourceUrl.hostname, ...localhostAllowedOrigins()];

  const mcpHandler = createMcpHandler(
    async (ctx: McpRequestContext) => {
      const extra = ctx.authInfo?.extra as
        | { accessToken: string; refreshToken: string; session: Record<string, string> }
        | undefined;
      if (!extra) throw new Error('Missing AFP auth context');
      const apicore = afpClient();
      apicore.token = {
        accessToken: extra.accessToken,
        refreshToken: extra.refreshToken,
        tokenExpires: (ctx.authInfo?.expiresAt ?? 0) * 1000,
        authType: 'credentials',
      };
      return createServer(apicore, extra.session);
    },
    { legacy: 'stateless', onerror: (error) => console.error('MCP handler error:', error) },
  );

  const app = new Hono();

  app.get('/health', (c) => c.json({ status: 'ok' }));

  const wellKnown = (c: Context) => oauthMetadataResponse(c.req.raw, authMetadataOptions) ?? c.notFound();
  app.get('/.well-known/oauth-authorization-server', wellKnown);
  app.get('/.well-known/oauth-protected-resource/mcp', wellKnown);
  app.options('/.well-known/oauth-authorization-server', wellKnown);
  app.options('/.well-known/oauth-protected-resource/mcp', wellKnown);

  app.post('/oauth/register', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { redirect_uris?: unknown };
    return c.json({
      client_id: serverUrl,
      client_id_issued_at: Math.floor(Date.now() / 1000),
      redirect_uris: Array.isArray(body?.redirect_uris) ? body.redirect_uris : [],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    }, 201);
  });

  app.get('/oauth/authorize', (c) => {
    const redirect_uri = c.req.query('redirect_uri');
    const code_challenge = c.req.query('code_challenge');
    const state = c.req.query('state');
    const client_id = c.req.query('client_id');
    if (!redirect_uri || !code_challenge) {
      return c.text('Missing required OAuth2 parameters', 400);
    }
    if (!isAllowedRedirectUri(redirect_uri, allowedUris, allowPowerPlatform)) {
      return c.text('Invalid redirect_uri: not in the allowed list', 400);
    }
    const nonce = generateNonce();
    return c.html(buildLoginPage({ redirectUri: redirect_uri, codeChallenge: code_challenge, state, clientId: client_id, nonce }), 200, {
      'Content-Security-Policy': `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; connect-src 'self'; form-action 'none'; frame-ancestors 'none'`,
      'X-Frame-Options': 'DENY',
      'X-Content-Type-Options': 'nosniff',
    });
  });

  const parseTokenRequestBody = async (c: Context): Promise<Record<string, any> | null> => {
    try {
      return await c.req.parseBody();
    } catch {
      return null;
    }
  };

  app.post('/oauth/token', async (c) => {
    // RFC 6749 §5.1
    c.header('Cache-Control', 'no-store');
    const body = await parseTokenRequestBody(c);
    if (!body) {
      return c.json({ error: 'invalid_request', error_description: 'Invalid request body' }, 400);
    }
    const { grant_type } = body;

    if (grant_type === 'afp_credentials') {
      const { username: reqUsername, password: reqPassword, redirect_uri, code_challenge } = body;
      if (!reqUsername || !reqPassword || !redirect_uri || !code_challenge) {
        return c.json({ error: 'invalid_request', error_description: 'Missing required fields' }, 400);
      }
      if (!isAllowedRedirectUri(redirect_uri, allowedUris, allowPowerPlatform)) {
        return c.json({ error: 'invalid_request', error_description: 'Invalid redirect_uri' }, 400);
      }
      let afpToken: AfpAuthToken;
      try {
        afpToken = await afpClient().authenticate({ username: reqUsername, password: reqPassword });
      } catch {
        return c.json({ error: 'invalid_grant', error_description: 'Identifiants AFP invalides' }, 401);
      }
      if (!(await isAllowed(reqUsername))) {
        return c.json({ error: 'access_denied', error_description: 'This account has no access' }, 403);
      }
      const code = await encryptAuthCode(authCodeKey, {
        u: reqUsername,
        at: afpToken.accessToken,
        rt: afpToken.refreshToken,
        exp: afpToken.tokenExpires,
        aud: resourceUrl.toString(),
        codeChallenge: code_challenge,
        redirectUri: redirect_uri,
      });
      return c.json({ code });
    }

    if (grant_type === 'authorization_code') {
      const { code, code_verifier, redirect_uri } = body;
      if (!code || !code_verifier || !redirect_uri) {
        return c.json({ error: 'invalid_request', error_description: 'Missing code, code_verifier or redirect_uri' }, 400);
      }
      let authCode: Awaited<ReturnType<typeof decryptAuthCode>>;
      try {
        authCode = await decryptAuthCode(authCodeKey, code);
      } catch {
        return c.json({ error: 'invalid_grant', error_description: 'Auth code expired or invalid' }, 400);
      }
      const expectedChallenge = await sha256Base64Url(code_verifier);
      if (expectedChallenge !== authCode.codeChallenge) {
        return c.json({ error: 'invalid_grant', error_description: 'PKCE verification failed' }, 400);
      }
      if (authCode.redirectUri !== redirect_uri) {
        return c.json({ error: 'invalid_grant', error_description: 'redirect_uri mismatch' }, 400);
      }

      return c.json(await mintTokenResponse(
        { accessToken: authCode.at, refreshToken: authCode.rt, tokenExpires: authCode.exp },
        authCode.u,
      ));
    }

    if (grant_type === 'refresh_token') {
      const { refresh_token } = body;
      if (!refresh_token) {
        return c.json({ error: 'invalid_request', error_description: 'Missing refresh_token' }, 400);
      }
      let afpRefreshToken: string;
      let username: string;
      try {
        ({ afpRefreshToken, username } = await decryptAfpRefreshToken(refreshKey, refresh_token));
      } catch {
        return c.json({ error: 'invalid_grant', error_description: 'Invalid refresh token' }, 401);
      }
      let newAfpToken: AfpAuthToken;
      try {
        const client = afpClient();
        client.token = { accessToken: '', refreshToken: afpRefreshToken, tokenExpires: 0, authType: 'credentials' };
        newAfpToken = await client.authenticate();
      } catch {
        return c.json({ error: 'invalid_grant', error_description: 'Refresh token expired, please sign in again' }, 401);
      }
      if (!(await isAllowed(username))) {
        return c.json({ error: 'invalid_grant', error_description: 'This account has no access' }, 401);
      }
      return c.json(await mintTokenResponse(newAfpToken, username));
    }

    return c.json({ error: 'unsupported_grant_type' }, 400);
  });

  app.all('/mcp', originValidation(mcpOriginHostnames), async (c) => {
    const auth = await authGate(c.req.raw);
    if (auth instanceof Response) return auth;
    return mcpHandler.fetch(c.req.raw, { authInfo: auth });
  });

  return app;
}

export async function startHttpServer() {
  const config = resolveHttpConfig();
  const app = await createHttpApp(config);
  Bun.serve({ port: config.port, fetch: app.fetch });
  console.log(`MCP HTTP server listening on port ${config.port}`);
}
