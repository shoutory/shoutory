interface Client {
  query(sql: string, params?: unknown[]): Promise<unknown>;
}

/**
 * Makes an account, named by its address or its id, an instance admin, as the server's admin link would. A test that
 * needs an admin says so here; signing up first makes nobody one.
 */
export async function makeInstanceAdmin(client: Client, account: string): Promise<void> {
  await client.query(
    `INSERT INTO app.instance_admins (user_id) SELECT id FROM auth."user" WHERE email = $1 OR id::text = $1
       ON CONFLICT DO NOTHING`,
    [account],
  );
}

/**
 * An admin nobody signs in as, for a test that only needs the instance to have one: sign-up is closed without it. It is
 * suspended, so it never counts as an admin who can run the instance.
 */
export async function plantAbsentAdmin(client: Client): Promise<void> {
  await client.query(
    `WITH made AS (
       INSERT INTO auth."user" (name, email, email_verified, suspended_at)
         VALUES ('Absent', 'absent-admin@example.test', true, now()) RETURNING id)
     INSERT INTO app.instance_admins (user_id) SELECT id FROM made`,
  );
}
