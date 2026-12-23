// The parts of n8n's interfaces these nodes use. n8n's own packages are not installed here.

export type Values = Record<string, unknown>;

export interface Item {
  json: Values;
  pairedItem?: { item: number };
}

export interface HttpOptions {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: unknown;
  timeout: number;
  disableFollowRedirect: boolean;
  ignoreHttpStatusErrors: boolean;
  returnFullResponse: boolean;
}

export interface Context {
  getCredentials(name: string): Promise<Values>;
  helpers: { httpRequest(options: HttpOptions): Promise<unknown> };
}

export interface ExecuteContext extends Context {
  getInputData(): Item[];
  getNodeParameter(name: string, item: number, fallback?: unknown): unknown;
}

export interface HookContext extends Context {
  getNodeParameter(name: string): unknown;
  getWorkflowStaticData(type: "node"): Values;
  getNodeWebhookUrl(name: "default"): string | undefined;
}

export interface WebhookContext {
  getWorkflowStaticData(type: "node"): Values;
  getHeaderData(): Values;
  getRequestObject(): { rawBody?: unknown };
  getResponseObject(): { status(code: number): { end(): void } };
}
