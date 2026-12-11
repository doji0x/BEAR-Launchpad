import { isIP } from 'node:net';
import { requireValue } from '../../../base44/shared/solRewards/primitives.js';

// A hostname, never a URL, shell fragment, environment expression or Caddy directive.
export function launchDomain(value) {
  requireValue(typeof value === 'string' && value.length <= 253 && !isIP(value) &&
    value.includes('.') && value.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) &&
    /[a-z]/.test(value.split('.').at(-1)),'HOST_DOMAIN_INVALID');
  return value;
}
