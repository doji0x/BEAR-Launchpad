import test from 'node:test';
import assert from 'node:assert/strict';
import { requireAdmin } from '../../../base44/shared/solRewards/admin.js';

test('unsigned and non-admin callers are denied and auth failures stay distinguishable', async () => {
  for (const [me, status] of [[async () => null, 401], [async () => ({ id: 'member', role: 'user' }), 403],
    [async () => { throw { status: 401 }; }, 401], [async () => { throw new Error('secret-in-error'); }, 503]]) {
    const logs = [];
    const access = await requireAdmin({ auth: { me } }, { sink: line => logs.push(line) });
    assert.equal(access.response.status, status);
    assert.ok(!JSON.stringify(logs).includes('secret-in-error'));
    assert.equal(access.user, null);
  }
});
test('admin identity comes from auth.me and telemetry failure cannot authorize a caller', async () => {
  const access = await requireAdmin({ auth: { me: async () => ({ id: 'admin-id', role: 'admin' }) } });
  assert.equal(access.user.id, 'admin-id'); assert.equal(access.response, null);
  const denied = await requireAdmin({ auth: { me: async () => null } }, { sink: () => { throw new Error('down'); } });
  assert.equal(denied.response.status, 401);
});
