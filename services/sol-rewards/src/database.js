// Accept an explicitly configured pg Pool; never infer a production connection.
// A single checked-out connection owns every statement in a business transaction.
export async function transaction(pool, operation) {
  const client = await pool.connect();
  let broken = false;
  try {
    await client.query('BEGIN');
    await client.query("SET LOCAL lock_timeout = '5s'");
    await client.query("SET LOCAL statement_timeout = '15s'");
    const result = await operation(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    // A lost COMMIT response is uncertain. Callers replay the same identity;
    // this helper never retries a potentially non-idempotent callback.
    try { await client.query('ROLLBACK'); } catch { broken = true; }
    throw error;
  } finally { client.release(broken); }
}
