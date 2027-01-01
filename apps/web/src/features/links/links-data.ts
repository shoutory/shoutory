import { z } from "zod";

// The UTM presets and the one link shortener of a workspace, as the server answers them. The shortener's key is never
// in an answer: only the settings.
export const presetSchema = z.object({
  id: z.string(),
  name: z.string(),
  source: z.string(),
  medium: z.string(),
  campaign: z.string(),
  content: z.string().nullable(),
  term: z.string().nullable(),
});
export type Preset = z.infer<typeof presetSchema>;

export const presetList = z.object({ items: z.array(presetSchema) });

export const shortenerSchema = z.discriminatedUnion("configured", [
  z.object({ configured: z.literal(false) }),
  z.object({
    configured: z.literal(true),
    endpoint: z.string(),
    url_field: z.string(),
    auth_header: z.enum(["authorization", "x-api-key"]),
    response_path: z.string(),
  }),
]);
export type Shortener = z.infer<typeof shortenerSchema>;

const VERDICTS = ["ok", "key_refused", "bad_status", "bad_path", "timeout", "refused"] as const;
export const verdictSchema = z.object({ verdict: z.enum(VERDICTS) });

export const presetsPath = (workspace: string) => `/api/v1/workspaces/${workspace}/utm-presets`;
export const shortenerPath = (workspace: string) => `/api/v1/workspaces/${workspace}/link-shortener`;

/** The warnings a schedule, publish or queue answer carries when links stayed as written. */
export const linkWarnings = z
  .array(z.object({ reason: z.string(), variant: z.string(), count: z.number() }))
  .optional();
/** How many links stayed long, over every variant of an answer. */
export const keptLong = (warnings: z.infer<typeof linkWarnings>): number =>
  (warnings ?? []).reduce((sum, one) => sum + one.count, 0);
