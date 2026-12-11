import { readFile,readdir } from 'node:fs/promises';
import { createHash,createHmac,pbkdf2Sync,randomBytes,timingSafeEqual } from 'node:crypto';
import { exactKeys,requireValue } from '../../../base44/shared/solRewards/primitives.js';

export const hostRoles = Object.freeze(['writer','reader','inventory','reserver','mint_signer','launch_verifier','launch_sender',
  'receipt_indexer','funding_reviewer','cash_reconciler','cash_reserver','fee_historian','worker_builder','worker_signer','worker_delivery','scheduler']);
function verifier(password,salt = randomBytes(16).toString('base64')) {
  const salted = pbkdf2Sync(password,Buffer.from(salt,'base64'),4096,32,'sha256');
  try {
    const client = createHmac('sha256',salted).update('Client Key').digest(),stored = createHash('sha256').update(client).digest('base64'); client.fill(0);
    const server = createHmac('sha256',salted).update('Server Key').digest('base64');
    return `SCRAM-SHA-256$4096:${salt}$${stored}:${server}`;
  } finally { salted.fill(0); }
}
export async function migrateHost(pool,credentials) {
  exactKeys(credentials,hostRoles);
  for (const password of Object.values(credentials)) requireValue(typeof password === 'string' && /^[a-f0-9]{64}$/.test(password),'HOST_CREDENTIALS_INVALID');
  const directory = new URL('../migrations/',import.meta.url),files = (await readdir(directory)).filter(name => /^\d{3}_.*\.sql$/.test(name)).sort();
  const grants = (await readdir(directory)).filter(name => name.endsWith('-grants.sql')).sort();
  const client = await pool.connect();
  try {
    await client.query('BEGIN'); await client.query("SELECT pg_advisory_xact_lock(hashtextextended('bullpad-schema-migration',0))");
    for (const role of hostRoles) {
      const group = `sol_rewards_${role}`,login = `burn_login_${role}`;
      if (!(await client.query('SELECT 1 FROM pg_roles WHERE rolname=$1',[group])).rowCount) await client.query(`CREATE ROLE ${group} NOLOGIN NOSUPERUSER NOCREATEROLE NOCREATEDB NOREPLICATION NOBYPASSRLS`);
      const { rows: [groupRole] } = await client.query('SELECT rolcanlogin,rolsuper,rolcreaterole,rolcreatedb,rolreplication,rolbypassrls FROM pg_roles WHERE rolname=$1',[group]);
      requireValue(Object.values(groupRole).every(value => value === false) && !(await client.query('SELECT 1 FROM pg_auth_members m JOIN pg_roles r ON r.oid=m.member WHERE r.rolname=$1',[group])).rowCount,'HOST_ROLE_CONFLICT');
      const { rows: [existing] } = await client.query('SELECT rolpassword,rolsuper,rolcreaterole,rolcreatedb,rolreplication,rolbypassrls FROM pg_authid WHERE rolname=$1',[login]);
      if (existing) {
        const salt = /^SCRAM-SHA-256\$4096:([A-Za-z0-9+/]+=*)\$/.exec(existing.rolpassword)?.[1];
        requireValue(salt && !existing.rolsuper && !existing.rolcreaterole && !existing.rolcreatedb && !existing.rolreplication && !existing.rolbypassrls,'HOST_ROLE_CONFLICT');
        const expected = Buffer.from(verifier(credentials[role],salt)),actual = Buffer.from(existing.rolpassword);
        requireValue(expected.length === actual.length && timingSafeEqual(expected,actual),'HOST_ROLE_CONFLICT');
      } else await client.query(`CREATE ROLE ${login} LOGIN NOSUPERUSER NOCREATEROLE NOCREATEDB NOREPLICATION NOBYPASSRLS PASSWORD '${verifier(credentials[role])}'`);
      const memberships = (await client.query('SELECT p.rolname FROM pg_auth_members m JOIN pg_roles p ON p.oid=m.roleid JOIN pg_roles u ON u.oid=m.member WHERE u.rolname=$1',[login])).rows;
      requireValue(memberships.every(row => row.rolname === group),'HOST_ROLE_CONFLICT');
      await client.query(`GRANT ${group} TO ${login}`);
    }
    await client.query('CREATE TABLE IF NOT EXISTS public.bullpad_schema_migrations(name text PRIMARY KEY,sha256 text NOT NULL,applied_at timestamptz NOT NULL DEFAULT clock_timestamp())');
    await client.query('REVOKE ALL ON public.bullpad_schema_migrations FROM PUBLIC');
    let applied = 0;
    for (const name of [...files,...grants]) {
      const sql = await readFile(new URL(name,directory),'utf8'),hash = createHash('sha256').update(sql).digest('hex');
      const { rows: [prior] } = await client.query('SELECT sha256 FROM public.bullpad_schema_migrations WHERE name=$1',[name]);
      requireValue(!prior || prior.sha256 === hash,'HOST_MIGRATION_CHANGED');
      if (!prior) { await client.query(sql); await client.query('INSERT INTO public.bullpad_schema_migrations(name,sha256) VALUES($1,$2)',[name,hash]); applied++; }
    }
    await client.query('COMMIT'); return { applied,total: files.length+grants.length };
  } catch (error) { await client.query('ROLLBACK'); throw error; }
  finally { client.release(); }
}
