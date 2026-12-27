import { cleanName } from "@shoutory/core/names/clean-name";
import { z } from "zod";
import { type App, defineRoute, registeredRoutes } from "../../http/define-route.js";
import { signedPageQuery } from "../../http/input.js";
import { loggedDeprecation } from "../../public/v1/deprecation.js";
import { PageResult } from "../../public/v1/envelope.js";

// The calls keys and connected apps made to one workspace. A person needs developers.manage; a key or an app needs the
// scope that reads requests as well, within that person's permission.
const PATH = "/api/v1/workspaces/{workspace_id}/request-log";

const uuid = z.uuid().transform((id) => id.toLowerCase());
const query = signedPageQuery.extend({
  principal: uuid.optional(),
  status: z.enum(["success", "4xx", "5xx"]).optional(),
});

const row = z.object({
  at: z.string(),
  request_id: z.string(),
  method: z.string(),
  route: z.string(),
  status: z.number().int(),
  duration_ms: z.number().int(),
  tool: z.string().nullable(),
  principal: z.object({
    kind: z.enum(["api_key", "app", "removed"]),
    id: z.string(),
    name: z.string().nullable(),
  }),
  deprecation: z.object({ sunset: z.string(), replacement: z.string() }).optional(),
});

interface Logged {
  id: string;
  at: Date;
  position_at: string;
  request_id: string;
  method: string;
  route: string;
  status: number;
  duration_ms: number;
  tool: string | null;
  principal_kind: "api_key" | "app" | "removed";
  principal_id: string;
  principal_name: string | null;
}

const shape = (logged: Logged) => ({
  at: logged.at.toISOString(),
  request_id: logged.request_id,
  method: logged.method,
  route: logged.route,
  status: logged.status,
  duration_ms: logged.duration_ms,
  tool: logged.tool,
  principal: {
    kind: logged.principal_kind,
    id: logged.principal_id,
    name: logged.principal_name === null ? null : cleanName(logged.principal_name),
  },
  position: { createdAt: logged.position_at, id: logged.id },
});

export function registerRequestLog(app: App): void {
  defineRoute(app, {
    method: "get",
    path: PATH,
    policy: "either",
    scope: "requests:read",
    publicApi: true,
    access: { workspace: "workspace_id", permission: "developers.manage" },
    params: z.strictObject({ workspace_id: uuid }),
    query,
    page: true,
    output: row,
    handler: async ({ tx, scope, query: asked, position }) => {
      const found = await tx.query<Logged>("SELECT * FROM app.request_log_list($1, $2, $3, $4, $5, $6)", [
        scope.workspaceId,
        asked.principal ?? null,
        asked.status ?? null,
        asked.limit,
        position?.createdAt ?? null,
        position?.id ?? null,
      ]);
      const routes = registeredRoutes(app);
      const rows = found.rows.map((logged) => {
        const deprecation = loggedDeprecation(routes, logged.method, logged.route);
        return { ...shape(logged), ...(deprecation && { deprecation }) };
      });
      return new PageResult(rows, asked.limit, (last) => ({
        createdAt: String((last as ReturnType<typeof shape>).position.createdAt),
        id: String((last as ReturnType<typeof shape>).position.id),
      }));
    },
  });
}
