import { z } from "zod";

// The shapes of the AI key and server routes, and what a person may choose between when adding a key.

const keySchema = z.object({
  id: z.string(),
  provider: z.string(),
  server_id: z.string().nullable(),
  label: z.string(),
  last4: z.string().nullable(),
  created_at: z.string(),
  updated_at: z.string(),
  added_by: z.string().nullable(),
  // Only the organization's own keys carry the workspaces they serve.
  workspace_ids: z.array(z.string()).default([]),
});
export type KeyRow = z.output<typeof keySchema>;

const serverSchema = z.object({ id: z.string(), base_url: z.string() });
export type Server = z.infer<typeof serverSchema>;

export const workspaceViewSchema = z.object({
  keys: z.array(keySchema),
  organization_providers: z.array(z.string()),
  servers: z.array(serverSchema),
});

export const organizationKeysSchema = z.object({ keys: z.array(keySchema) });

const usingKey = z.object({ id: z.string(), workspace_id: z.string().nullable(), label: z.string() });
export const serversSchema = z.object({
  can_add: z.boolean(),
  servers: z.array(serverSchema.extend({ keys: z.array(usingKey) })),
});
export type ServerRow = z.infer<typeof serversSchema>["servers"][number];

export const createdSchema = z.object({ id: z.string() });

const VERDICTS = [
  "ok",
  "rejected_key",
  "unreachable",
  "blocked_address",
  "redirect",
  "rate_limited",
  "bad_answer",
] as const;
export type Verdict = (typeof VERDICTS)[number];
export const verdictSchema = z.object({ verdict: z.enum(VERDICTS) });

export const workspaceKeysPath = (workspace: string) => `/api/v1/workspaces/${workspace}/ai/keys`;
export const organizationAiPath = (organization: string) => `/api/v1/organizations/${organization}/ai`;

// The terms are linked and nothing is claimed about them; a server of the organization has none.
const VENDORS = [
  { provider: "openai", name: "OpenAI", terms: "https://developers.openai.com/api/docs/guides/your-data" },
  {
    provider: "anthropic",
    name: "Anthropic",
    terms: "https://platform.claude.com/docs/en/manage-claude/api-and-data-retention",
  },
  { provider: "groq", name: "Groq", terms: "https://console.groq.com/docs/your-data" },
  {
    provider: "deepseek",
    name: "DeepSeek",
    terms: "https://cdn.deepseek.com/policies/en-US/deepseek-open-platform-terms-of-service.html",
  },
] as const;

export interface ProviderChoice {
  /** The provider, or the id of a server. */
  readonly value: string;
  readonly name: string;
  readonly provider: string;
  readonly server_id?: string;
  readonly terms?: string;
}

const ofVendors: readonly ProviderChoice[] = VENDORS.map((vendor) => ({ value: vendor.provider, ...vendor }));
const ofServer = (server: Server): ProviderChoice => ({
  value: server.id,
  name: server.base_url,
  provider: "openai_compatible",
  server_id: server.id,
});

export const vendorOf = (provider: string) => ofVendors.find((one) => one.provider === provider);

/** Who a stored key is for. */
export function providerOf(
  key: Pick<KeyRow, "provider" | "server_id">,
  servers: readonly Server[],
): ProviderChoice {
  const server = servers.find((one) => one.id === key.server_id);
  if (server) return ofServer(server);
  return vendorOf(key.provider) ?? { value: key.provider, name: key.provider, provider: key.provider };
}

/** What may still take a key: each provider and server holds one live key for one owner. */
export function openChoices(keys: readonly KeyRow[], servers: readonly Server[]): ProviderChoice[] {
  const taken = new Set(keys.map((key) => key.server_id ?? key.provider));
  return [...ofVendors, ...servers.map(ofServer)].filter((choice) => !taken.has(choice.value));
}
