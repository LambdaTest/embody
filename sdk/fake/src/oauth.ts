import { createHash, randomBytes } from 'node:crypto';
import { json, type Reply } from './http.ts';
import type { Clock, FakeUser } from './leases.ts';

export interface OAuthClient {
  client_id: string;
  redirect_uris: string[];
  client_name?: string;
}

export interface ResourceServer {
  id: string;
  secret: string;
  resource: string;
}

interface Grant {
  clientId: string;
  redirectUri: string;
  challenge: string;
  resource: string;
  scope: string;
  user: FakeUser;
  expiresAt: number;
}

interface IssuedToken {
  clientId: string;
  resource: string;
  scope: string;
  user: FakeUser;
  expiresAt: number;
  issuedAt: number;
}

export const devClient: OAuthClient = {
  client_id: 'lt-agent-dev',
  client_name: 'Agent Infra dev client',
  redirect_uris: ['http://127.0.0.1/callback', 'http://localhost/callback'],
};

export const devResourceServer: ResourceServer = { id: 'fake-mcp', secret: 'fake-mcp-secret', resource: 'http://127.0.0.1:8791/mcp' };

const codeLifetimeMs = 60_000;
const accessLifetimeSeconds = 3600;

export interface OAuthServerOptions {
  clock: Clock;
  issuer: () => string;
  users: FakeUser[];
  clients: OAuthClient[];
  resourceServers: ResourceServer[];
  agentKeyFor: (user: FakeUser, audience: string) => string;
  revokeAgentKeys: () => void;
  allowHttpClientMetadata: boolean;
}

const verifierPattern = /^[A-Za-z0-9\-._~]{43,128}$/;
const challengePattern = /^[A-Za-z0-9_-]{43}$/;

export class OAuthServer {
  private readonly options: OAuthServerOptions;
  private readonly codes = new Map<string, Grant>();
  private readonly accessTokens = new Map<string, IssuedToken>();
  private readonly refreshTokens = new Map<string, IssuedToken>();

  constructor(options: OAuthServerOptions) {
    this.options = options;
  }

  metadata(): Reply {
    const issuer = this.options.issuer();
    return json(200, {
      issuer,
      authorization_endpoint: `${issuer}/oauth/authorize`,
      token_endpoint: `${issuer}/oauth/token`,
      introspection_endpoint: `${issuer}/oauth/introspect`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      introspection_endpoint_auth_methods_supported: ['client_secret_basic'],
      scopes_supported: ['leases'],
      client_id_metadata_document_supported: true,
    });
  }

  // No login page: the fake approves at once, as login_hint's user or the first user.
  async authorize(query: URLSearchParams): Promise<Reply> {
    const clientId = query.get('client_id') ?? '';
    const redirectUri = query.get('redirect_uri') ?? '';
    const client = await this.client(clientId);
    if (!client) return json(400, { error: 'invalid_client', error_description: `unknown client_id ${clientId}` });
    if (!redirectAllowed(client, redirectUri)) return json(400, { error: 'invalid_request', error_description: 'redirect_uri is not registered for this client' });
    const back = (params: Record<string, string>) => {
      const target = new URL(redirectUri);
      for (const [key, value] of Object.entries(params)) target.searchParams.set(key, value);
      const state = query.get('state');
      if (state) target.searchParams.set('state', state);
      return { status: 302, headers: { location: target.toString() } };
    };
    if (query.get('response_type') !== 'code') return back({ error: 'unsupported_response_type' });
    if (!challengePattern.test(query.get('code_challenge') ?? '') || query.get('code_challenge_method') !== 'S256') {
      return back({ error: 'invalid_request', error_description: 'PKCE with code_challenge_method S256 and a 43-character base64url code_challenge is required' });
    }
    const resource = query.get('resource') ?? '';
    if (!resource) return back({ error: 'invalid_target', error_description: 'resource (RFC 8707) is required' });
    if (!this.options.resourceServers.some((item) => item.resource === resource)) {
      return back({ error: 'invalid_target', error_description: `${resource} is not a registered resource` });
    }
    const hint = query.get('login_hint');
    const user = hint ? this.options.users.find((item) => item.username === hint) : this.options.users[0];
    if (!user) return back({ error: 'access_denied', error_description: `no user ${hint}` });
    const code = 'fac_' + randomBytes(24).toString('base64url');
    this.codes.set(code, {
      clientId,
      redirectUri,
      challenge: query.get('code_challenge')!,
      resource,
      scope: query.get('scope') || 'leases',
      user,
      expiresAt: this.options.clock.now() + codeLifetimeMs,
    });
    return back({ code });
  }

  token(form: URLSearchParams): Reply {
    const now = this.options.clock.now();
    switch (form.get('grant_type')) {
      case 'authorization_code': {
        const code = form.get('code') ?? '';
        const grant = this.codes.get(code);
        this.codes.delete(code);
        if (!grant || grant.expiresAt < now) return tokenError('invalid_grant', 'unknown or expired code');
        if (grant.clientId !== form.get('client_id')) return tokenError('invalid_grant', 'code was issued to another client');
        if (grant.redirectUri !== form.get('redirect_uri')) return tokenError('invalid_grant', 'redirect_uri does not match');
        const verifier = form.get('code_verifier') ?? '';
        if (!verifierPattern.test(verifier)) return tokenError('invalid_grant', 'code_verifier must be 43 to 128 unreserved characters (RFC 7636)');
        if (createHash('sha256').update(verifier).digest('base64url') !== grant.challenge) return tokenError('invalid_grant', 'PKCE verification failed');
        const resource = form.get('resource');
        if (resource && resource !== grant.resource) return tokenError('invalid_target', 'resource differs from the authorization request');
        return this.issue({ clientId: grant.clientId, resource: grant.resource, scope: grant.scope, user: grant.user, issuedAt: now, expiresAt: now + accessLifetimeSeconds * 1000 });
      }
      case 'refresh_token': {
        const refresh = form.get('refresh_token') ?? '';
        const previous = this.refreshTokens.get(refresh);
        this.refreshTokens.delete(refresh);
        if (!previous || previous.clientId !== form.get('client_id')) return tokenError('invalid_grant', 'unknown refresh token');
        return this.issue({ ...previous, issuedAt: now, expiresAt: now + accessLifetimeSeconds * 1000 });
      }
    }
    return tokenError('unsupported_grant_type', 'use authorization_code or refresh_token');
  }

  introspect(authorization: string, form: URLSearchParams): Reply {
    const [scheme, encoded] = authorization.split(' ');
    const [id, secret] = Buffer.from(encoded ?? '', 'base64').toString('utf8').split(':');
    const caller = this.options.resourceServers.find((item) => item.id === id && item.secret === secret);
    if (scheme !== 'Basic' || !caller) return json(401, { error: 'invalid_client' }, { 'www-authenticate': 'Basic realm="introspection"' });
    const issued = this.accessTokens.get(form.get('token') ?? '');
    const now = this.options.clock.now();
    // A token is active only for the resource server it was issued to; another one learns nothing about it.
    if (!issued || issued.expiresAt <= now || issued.resource !== caller.resource) return json(200, { active: false });
    return json(200, {
      active: true,
      token_type: 'Bearer',
      client_id: issued.clientId,
      scope: issued.scope,
      sub: `user:${issued.user.userId}`,
      username: issued.user.username,
      aud: issued.resource,
      iss: this.options.issuer(),
      iat: Math.floor(issued.issuedAt / 1000),
      exp: Math.floor(issued.expiresAt / 1000),
      lease_credential: { type: 'bearer', token: this.options.agentKeyFor(issued.user, issued.resource) },
    });
  }

  revokeAll(): void {
    this.accessTokens.clear();
    this.refreshTokens.clear();
    this.options.revokeAgentKeys();
  }

  private issue(token: IssuedToken): Reply {
    const access = 'fat_' + randomBytes(24).toString('base64url');
    const refresh = 'frt_' + randomBytes(24).toString('base64url');
    this.accessTokens.set(access, token);
    this.refreshTokens.set(refresh, token);
    return json(200, { access_token: access, token_type: 'Bearer', expires_in: accessLifetimeSeconds, refresh_token: refresh, scope: token.scope }, { 'cache-control': 'no-store' });
  }

  // Client ID metadata documents: a client_id that is a URL names a JSON document listing its redirect URIs.
  private async client(clientId: string): Promise<OAuthClient | undefined> {
    const known = this.options.clients.find((item) => item.client_id === clientId);
    if (known) return known;
    if (!clientId.startsWith('https://') && !(this.options.allowHttpClientMetadata && clientId.startsWith('http://'))) return undefined;
    try {
      const response = await fetch(clientId, { signal: AbortSignal.timeout(5000) });
      if (!response.ok) return undefined;
      const document = (await response.json()) as OAuthClient;
      if (document.client_id !== clientId || !Array.isArray(document.redirect_uris)) return undefined;
      return document;
    } catch {
      return undefined;
    }
  }
}

// RFC 8252: a loopback redirect matches whatever port the native client picked.
function redirectAllowed(client: OAuthClient, redirectUri: string): boolean {
  let wanted: URL;
  try {
    wanted = new URL(redirectUri);
  } catch {
    return false;
  }
  return client.redirect_uris.some((registered) => {
    const allowed = new URL(registered);
    const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(allowed.hostname);
    return (
      allowed.protocol === wanted.protocol &&
      allowed.hostname === wanted.hostname &&
      allowed.pathname === wanted.pathname &&
      allowed.search === wanted.search &&
      (loopback || allowed.port === wanted.port)
    );
  });
}

function tokenError(error: string, description: string): Reply {
  return json(400, { error, error_description: description }, { 'cache-control': 'no-store' });
}
