// The seconds from `$2`, an epoch time, to `at`; null when it never came.
const after = (at) => `round((extract(epoch FROM ${at}) - $2::numeric)::numeric, 1)::float8`;
const first = (state) => `${after(`min(n.at) FILTER (WHERE n.state = '${state}')`)} AS ${state}`;
const PUBLISHING = `app.operations o
  JOIN app.post_variants v ON v.workspace_id = o.workspace_id AND v.id = o.variant_id`;

/** When each publication of the posts `$1` was admitted and first came to each state, in seconds from `$2`. */
export const PUBLICATION_TIMES_SQL = `SELECT o.id AS operation, ${after("o.created_at")} AS admitted,
    ${["claimed", "processing", "dispatching", "published"].map(first).join(", ")}
  FROM ${PUBLISHING}
  LEFT JOIN public.perf_writes n ON n.operation_id = o.id AND n.kind = 'operations'
  WHERE o.kind = 'publish' AND v.post_id = ANY ($1::uuid[])
  GROUP BY o.id, o.created_at ORDER BY claimed, o.id`;

/** The uploads of the posts `$1` that are open, counted by the address of the worker that began each. */
export const UPLOADING_SQL = `SELECT host(w.client) AS client, count(*)::int AS count FROM (
    SELECT (SELECT n.client FROM public.perf_writes n WHERE n.operation_id = o.id AND n.kind = 'operation_attempts'
        ORDER BY n.at DESC LIMIT 1) AS client
    FROM ${PUBLISHING}
    JOIN app.operation_attempts a ON a.workspace_id = o.workspace_id AND a.operation_id = o.id
    WHERE v.post_id = ANY ($1::uuid[]) AND a.step = 'prepare' AND a.finished_at IS NULL) w
  GROUP BY 1`;

/** Every attempt of each publication of the posts `$1`, its start and end in seconds from `$2`. */
export const ATTEMPTS_SQL = `SELECT o.id AS operation, a.step, ${after("a.started_at")} AS started_at,
    ${after("a.finished_at")} AS finished_at, a.http_status, a.error_class
  FROM ${PUBLISHING}
  JOIN app.operation_attempts a ON a.workspace_id = o.workspace_id AND a.operation_id = o.id
  WHERE o.kind = 'publish' AND v.post_id = ANY ($1::uuid[])
  ORDER BY a.started_at, a.id`;

// Every write of the ledger is noted with the address of the connection that made it, which names the container. An
// update that only moved the time of the next notice is left out: any worker's sweep of notices makes it, whoever holds
// the work, so it says nothing about who wrote it.
export const WRITES_SQL = [
  `CREATE TABLE IF NOT EXISTS public.perf_writes (kind text, operation_id uuid, state text, token bigint, client inet,
     leased boolean, until timestamptz, at timestamptz NOT NULL DEFAULT clock_timestamp())`,
  `CREATE OR REPLACE FUNCTION public.perf_note() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
     SET search_path TO 'pg_catalog', 'public', 'pg_temp' AS $$
     BEGIN
       IF TG_OP = 'UPDATE' THEN
         IF (to_jsonb(OLD) -> 'next_escalation_at') IS DISTINCT FROM (to_jsonb(NEW) -> 'next_escalation_at')
             AND to_jsonb(OLD) - ARRAY['next_escalation_at', 'updated_at']
               = to_jsonb(NEW) - ARRAY['next_escalation_at', 'updated_at'] THEN
           RETURN NEW;
         END IF;
       END IF;
       INSERT INTO public.perf_writes (kind, operation_id, state, token, client, leased, until) VALUES (TG_TABLE_NAME,
         coalesce(to_jsonb(NEW) ->> 'operation_id', to_jsonb(NEW) ->> 'id')::uuid, to_jsonb(NEW) ->> 'state',
         (to_jsonb(NEW) ->> 'fencing_token')::bigint, inet_client_addr(), to_jsonb(NEW) ->> 'lease_owner' IS NOT NULL,
         (to_jsonb(NEW) ->> 'next_attempt_at')::timestamptz);
       RETURN NEW;
     END $$`,
  ...["operations", "operation_attempts"].map(
    (table) => `CREATE OR REPLACE TRIGGER perf_note AFTER INSERT OR UPDATE ON app.${table}
       FOR EACH ROW EXECUTE FUNCTION public.perf_note()`,
  ),
];
