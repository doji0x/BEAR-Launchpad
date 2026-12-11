import { createServer } from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';
import { requireValue, RewardError } from '../../../base44/shared/solRewards/primitives.js';
import { verificationFailure } from '../../../base44/shared/solRewards/verificationFailure.js';

export function privateToken(value) {
  requireValue(typeof value === 'string' && /^[a-f0-9]{64}$/.test(value), 'PRIVATE_TOKEN_REQUIRED');
  return value;
}

// A public HTTP port is deliberately not a configuration option. Use a private
// TLS reverse proxy or a same-host connection; never forward browser cookies.
export function privateUrl(value) {
  let url;
  try { url = new URL(value); } catch { throw new RewardError('PRIVATE_URL_REQUIRED'); }
  requireValue(!url.username && !url.password && !url.search && !url.hash && url.pathname === '/' &&
    (url.protocol === 'https:' || (url.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(url.hostname))), 'PRIVATE_URL_REQUIRED');
  return url.origin;
}

async function readBody(request,maximumBodyBytes) {
  requireValue(request.headers['content-type'] === 'application/json' && !request.headers['content-encoding'], 'PRIVATE_BODY_INVALID');
  if (request.headers['content-length']) requireValue(/^\d+$/.test(request.headers['content-length']) && Number(request.headers['content-length']) <= maximumBodyBytes, 'PRIVATE_BODY_INVALID');
  let length = 0;
  const chunks = [];
  for await (const chunk of request) {
    length += chunk.length;
    requireValue(length <= maximumBodyBytes, 'PRIVATE_BODY_INVALID');
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw new RewardError('PRIVATE_BODY_INVALID'); }
}

const httpErrors = new Set(['PRIVATE_BODY_INVALID', 'INVALID_FIELDS', 'INVALID_ID', 'INVALID_BASE58', 'PRIVATE_ATTEMPT_UNAVAILABLE']);

export function createPrivateServer({ token, routes, log = () => {}, maxConcurrent = 4,maximumBodyBytes = 2048 }) {
  const digest = createHash('sha256').update(privateToken(token)).digest();
  requireValue(Number.isSafeInteger(maxConcurrent) && maxConcurrent > 0 && maxConcurrent <= 16, 'PRIVATE_LIMIT_INVALID');
  requireValue(Number.isSafeInteger(maximumBodyBytes) && maximumBodyBytes >= 2048 && maximumBodyBytes <= 8192,'PRIVATE_LIMIT_INVALID');
  let active = 0, stopping = false;
  const drained = new Set();
  const server = createServer({ maxHeaderSize: 8192, requestTimeout: 10000, headersTimeout: 5000, connectionsCheckingInterval: 1000, keepAliveTimeout: 1000 }, async (request, response) => {
    const requestId = crypto.randomUUID();
    let admitted = false, action = 'denied';
    response.setHeader('content-type', 'application/json');
    response.setHeader('cache-control', 'no-store');
    response.setHeader('x-content-type-options', 'nosniff');
    const reply = (status, value) => { response.statusCode = status; response.end(JSON.stringify(value)); };
    try {
      if (request.method === 'GET' && request.url === '/healthz') return reply(stopping ? 503 : 200, { status: stopping ? 'stopping' : 'ok' });
      const headers = request.rawHeaders.filter((_, i) => i % 2 === 0 && request.rawHeaders[i].toLowerCase() === 'authorization');
      const auth = request.headers.authorization;
      const credential = typeof auth === 'string' && /^Bearer [a-f0-9]{64}$/.test(auth) ? auth.slice(7) : '';
      if (headers.length !== 1 || !timingSafeEqual(digest, createHash('sha256').update(credential).digest()) || request.headers.origin) {
        response.setHeader('connection', 'close'); return reply(401, { code: 'PRIVATE_UNAUTHORIZED', requestId });
      }
      const route = routes[`${request.method} ${request.url}`];
      if (!route) return reply(404, { code: 'PRIVATE_NOT_FOUND', requestId });
      if (stopping || active >= maxConcurrent) return reply(503, { code: 'PRIVATE_BUSY', requestId });
      active++; admitted = true; action = route.action;
      // Body timeout bounds slow uploads. It does not cancel a committed signing
      // operation; a disconnected caller must recover the same attempt UUID.
      request.setTimeout(10000, () => request.destroy());
      const body = request.method === 'POST' ? await readBody(request,maximumBodyBytes) : undefined;
      request.setTimeout(0);
      reply(200, await route.handle(body, requestId));
    } catch (error) {
      const known = error instanceof RewardError && httpErrors.has(error.code);
      reply(known ? 400 : 503, { code: known ? error.code : verificationFailure(error).verificationReason, requestId });
    } finally {
      if (admitted) active--;
      if (active === 0) { for (const resolve of drained) resolve(); drained.clear(); }
      // No URL, request body, authorization header, provider error or key bytes.
      try { log({ event: 'private.request', requestId, action, status: response.statusCode }); } catch { /* transport logging never changes a saved signing result */ }
    }
  });
  server.maxConnections = 64;
  server.on('clientError', (_error, socket) => socket.destroy());
  return {
    server,
    async listen({ port = 0, host = '127.0.0.1' } = {}) {
      requireValue(['127.0.0.1', '::1'].includes(host) && Number.isInteger(port) && port >= 0 && port <= 65535, 'PRIVATE_BIND_INVALID');
      await new Promise((resolve, reject) => {
        const failed = error => { server.off('listening', ready); reject(error); };
        const ready = () => { server.off('error', failed); resolve(); };
        server.once('error', failed); server.once('listening', ready); server.listen(port, host);
      });
      return server.address();
    },
    async close() {
      stopping = true;
      if (!server.listening) return;
      // Wait for admitted work; do not tear down its database pool mid-COMMIT.
      await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      // A client may have disconnected while its signing handler still runs.
      // Socket closure alone does not prove the custody COMMIT is finished.
      if (active > 0) await new Promise(resolve => drained.add(resolve));
    },
  };
}
