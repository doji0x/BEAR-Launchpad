import { auditEvent, emitOperationalEvent } from './audit.js';

// Authorize before request parsing, RPC, service-role entities, inventory or signing.
export async function requireAdmin(base44, { route = 'publicPumpLaunch', sink, correlationId = crypto.randomUUID() } = {}) {
  let user;
  let unavailable = false;
  try { user = await base44.auth.me(); }
  catch (error) { unavailable = ![401, 403].includes(error?.status ?? error?.response?.status); }
  if (!unavailable && user?.role === 'admin' && typeof user.id === 'string' && user.id.length > 0) return { user, response: null };
  const reasonCode = unavailable ? 'AUTH_UNAVAILABLE' : user ? 'ADMIN_REQUIRED' : 'UNAUTHENTICATED';
  const status = unavailable ? 503 : user ? 403 : 401;
  const event = auditEvent(unavailable ? 'auth.unavailable' : 'auth.denied', { route, reasonCode }, { correlationId });
  try { emitOperationalEvent(event, sink); } catch { /* Telemetry failure cannot turn denial into authorization. */ }
  return { user: null, response: Response.json({ error: reasonCode, correlationId }, { status }) };
}
