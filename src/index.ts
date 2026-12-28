// Claude's connector for Grocy: MCP over Streamable HTTP, stateless, at
// APP_URL/mcp. Runs next to Grocy on the app platform.
//
// Env: GROCY_URL (Grocy inside the cluster), APP_URL (the public URL),
// OIDC_ISSUER, MCP_ALLOWED_GROUPS, PORT (8080).
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { AccessCheck, AuthError, MCP_PATH, METADATA_ROOT, settingsFrom } from './auth.ts';
import { Grocy } from './grocy.ts';
import { BadRequest, readJson, send } from './http.ts';
import { buildServer } from './tools.ts';

const settings = settingsFrom(process.env);
if (!process.env.GROCY_URL) throw new Error('GROCY_URL is not set');
const grocyUrl = new URL(process.env.GROCY_URL).href.replace(/\/+$/, '');
const access = new AccessCheck(settings);
const metadata = {
  resource: settings.resource,
  authorization_servers: [settings.issuer],
  bearer_methods_supported: ['header'],
  scopes_supported: ['openid', 'profile', 'email', 'groups'],
  resource_name: 'Grocy',
};

async function mcp(req: IncomingMessage, res: ServerResponse): Promise<void> {
  let email: string;
  try {
    email = await access.verify(req.headers.authorization);
  } catch (error) {
    if (!(error instanceof AuthError)) {
      console.error('could not check a token', error);
      return send(res, 503, { error: 'Sign-in is unavailable. Try again shortly.' }, { 'retry-after': '10' });
    }
    if (req.headers.authorization) console.info(error.message);
    const invalid = req.headers.authorization ? ', error="invalid_token"' : '';
    return send(res, 401, { error: 'Unauthorized.' }, { 'www-authenticate': `Bearer resource_metadata="${settings.metadataUrl}"${invalid}` });
  }
  // Stateless: no server-to-client stream to GET, no session to DELETE.
  if (req.method !== 'POST') return send(res, 405, { error: 'Method not allowed.' }, { allow: 'POST' });
  const body = await readJson(req);
  const server = buildServer(new Grocy(grocyUrl, email));
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on('close', () => {
    void transport.close();
    void server.close();
  });
  await server.connect(transport);
  await transport.handleRequest(req, res, body);
}

const server = createServer(async (req, res) => {
  const path = req.url!.split('?')[0];
  try {
    if (path === MCP_PATH) return await mcp(req, res);
    const readable = req.method === 'GET' || req.method === 'HEAD';
    if (readable && path === '/health') return send(res, 200, { ok: true });
    if (readable && (path === METADATA_ROOT || path === METADATA_ROOT + MCP_PATH)) return send(res, 200, metadata);
    send(res, 404, { error: 'Not found.' });
  } catch (error) {
    if (res.headersSent) return void res.destroy();
    if (error instanceof BadRequest) return send(res, error.status, { error: error.message });
    console.error(error);
    send(res, 500, { error: 'Something went wrong.' });
  }
});
const port = Number(process.env.PORT ?? 8080);
server.listen(port, () => console.log(`grocy-mcp listening on :${port}, for ${settings.resource}`));
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => {
    server.close(() => process.exit(0));
    server.closeIdleConnections();
  });
}
