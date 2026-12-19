import type { Fixture } from "../integration/auth/harness.js";

type Pool = ReturnType<Fixture["db"]["pool"]>;
type PoolClient = object;

// Records the text of every statement sent through the pools while a request runs.
export function recordStatements(pools: Pool[]): { texts: string[]; stop(): void } {
  const texts: string[] = [];
  const restores: (() => void)[] = [];
  type Loose = (...args: unknown[]) => unknown;
  const textOf = (first: unknown) =>
    typeof first === "string" ? first : String((first as { text?: unknown } | undefined)?.text ?? "");
  const wrapped = new WeakSet<object>();
  for (const pool of pools) {
    const target = pool as unknown as { query: Loose; connect: Loose };
    const { query, connect } = target;
    target.query = (...args) => {
      texts.push(textOf(args[0]));
      return query.apply(pool, args);
    };
    target.connect = async (...args) => {
      // The pool's own `query` asks for a client with a callback, which answers nothing here.
      const client = (await connect.apply(pool, args)) as PoolClient | undefined;
      if (client && !wrapped.has(client)) {
        wrapped.add(client);
        const inner = (client as unknown as { query: Loose }).query;
        (client as unknown as { query: Loose }).query = (...queryArgs) => {
          texts.push(textOf(queryArgs[0]));
          return inner.apply(client, queryArgs);
        };
      }
      return client;
    };
    restores.push(() => {
      target.query = query;
      target.connect = connect;
    });
  }
  return {
    texts,
    stop: () => {
      for (const restore of restores) restore();
    },
  };
}
