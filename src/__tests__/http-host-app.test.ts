import { describe, expect, it } from 'bun:test';
import { createHash } from 'node:crypto';
import type { ApiCore } from 'afpnews-api';
import { buildServer, createHttpApp } from '../http/server.js';

const base = 'https://host.example';
const redirectUri = 'http://localhost:1234/callback';
const verifier = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';

const token = (app: Awaited<ReturnType<typeof createHttpApp>>, body: Record<string, string>) =>
  app.request(`${base}/oauth/token`, { method: 'POST', body: new URLSearchParams(body) });

describe('createHttpApp embedded in a host app', () => {
  it('reopens the host session at each issue, seals it, and hands it to createServer', async () => {
    let opened = 0;
    let allowed = true;
    const seen: unknown[] = [];
    const app = await createHttpApp({
      jwtSecret: 'a-very-long-test-secret-of-32-chars-min',
      serverUrl: base,
      allowedUris: [],
      afpClient: () =>
        ({
          authenticate: async () => ({ accessToken: 'at', refreshToken: 'rt', tokenExpires: Date.now() + 7200_000 }),
        }) as unknown as ApiCore,
      isAllowed: async () => allowed,
      openSession: async username => ({
        data: { key: `${username}-secret-${++opened}` },
        expiresAt: Date.now() + 600_000,
      }),
      createServer: (apicore, session) => {
        seen.push({ at: (apicore.token as { accessToken: string }).accessToken, session });
        return buildServer(apicore);
      },
    });

    const { code } = await (await token(app, {
      grant_type: 'afp_credentials',
      username: 'jdoe',
      password: 'x',
      redirect_uri: redirectUri,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    })).json();
    expect(opened).toBe(0);

    const first = await (await token(app, {
      grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: redirectUri,
    })).json();
    // The shorter of the two lifetimes wins
    expect(first.expires_in).toBeLessThanOrEqual(600);
    expect(JSON.stringify(first)).not.toContain('jdoe-secret');

    const renewed = await (await token(app, { grant_type: 'refresh_token', refresh_token: first.refresh_token })).json();
    const res = await app.request(`${base}/mcp`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${renewed.access_token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('afp_search_articles');
    expect(seen[0]).toEqual({ at: 'at', session: { key: 'jdoe-secret-2' } });

    // Access withdrawn: neither renewal nor a new sign-in, and no session opened
    allowed = false;
    expect((await token(app, { grant_type: 'refresh_token', refresh_token: first.refresh_token })).status).toBe(401);
    const denied = await token(app, {
      grant_type: 'afp_credentials', username: 'jdoe', password: 'x', redirect_uri: redirectUri, code_challenge: 'x',
    });
    expect(denied.status).toBe(403);
    expect(denied.headers.get('cache-control')).toBe('no-store');
    expect(opened).toBe(2);
  });
});
