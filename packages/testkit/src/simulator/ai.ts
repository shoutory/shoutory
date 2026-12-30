import { type Handler, type SimReply, startSimulator } from "./server.js";

export const AI_SIMULATED_TEXT = "simulated answer";
const MODEL = "simulated-model";

export interface AiSimulator {
  readonly url: string;
  readonly requests: readonly {
    readonly method: string;
    readonly path: string;
    readonly headers: Readonly<Record<string, string>>;
  }[];
  /** The next request answers with this status and the provider's error shape, whatever it asks. */
  failNext(status: number): void;
  close(): Promise<void>;
}

// Read 2026-12-30. https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create
// The other two read the same shape: https://console.groq.com/docs/api-reference and
// https://api-docs.deepseek.com/api/create-chat-completion
const completion: Handler = () => ({
  status: 200,
  body: {
    id: "chatcmpl-simulated",
    object: "chat.completion",
    created: 1,
    model: MODEL,
    choices: [
      { index: 0, message: { role: "assistant", content: AI_SIMULATED_TEXT }, finish_reason: "stop" },
    ],
    usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
  },
});

// Read 2026-12-30. https://platform.claude.com/docs/en/api/messages/create
const message: Handler = () => ({
  status: 200,
  body: {
    id: "msg_simulated",
    type: "message",
    role: "assistant",
    model: MODEL,
    content: [{ type: "text", text: AI_SIMULATED_TEXT }],
    stop_reason: "end_turn",
    stop_sequence: null,
    usage: { input_tokens: 3, output_tokens: 2 },
  },
});

// Read 2026-12-30. https://developers.openai.com/api/reference/resources/models/methods/list,
// https://api-docs.deepseek.com/api/list-models and https://platform.claude.com/docs/en/api/models/list
const models: Handler = ({ headers }) => ({
  status: 200,
  body:
    headers["anthropic-version"] === undefined
      ? { object: "list", data: [{ id: MODEL, object: "model", created: 1, owned_by: "simulator" }] }
      : {
          data: [{ type: "model", id: MODEL, display_name: MODEL, created_at: "2026-01-01T00:00:00Z" }],
          has_more: false,
          first_id: MODEL,
          last_id: MODEL,
        },
});

const ERROR_TYPES: Readonly<Record<number, string>> = {
  401: "authentication_error",
  429: "rate_limit_error",
};

// Read 2026-12-30. https://platform.claude.com/docs/en/api/errors and
// https://developers.openai.com/api/docs/guides/error-codes
function failure(status: number, anthropic: boolean): SimReply {
  if (status >= 300 && status < 400) return { status, headers: { location: "http://169.254.169.254/" } };
  const type = ERROR_TYPES[status] ?? "api_error";
  const text = "the simulator refused the request";
  return {
    status,
    body: anthropic
      ? { type: "error", error: { type, message: text }, request_id: "req_simulated" }
      : { error: { message: text, type, param: null, code: null } },
  };
}

const ROUTES: Readonly<Record<string, Handler>> = {
  "POST /v1/chat/completions": completion,
  "POST /openai/v1/chat/completions": completion,
  "POST /chat/completions": completion,
  "POST /v1/messages": message,
  "GET /v1/models": models,
  "GET /openai/v1/models": models,
  "GET /models": models,
};

export async function startAiSimulator(): Promise<AiSimulator> {
  const failing: number[] = [];
  const routes = Object.fromEntries(
    Object.entries(ROUTES).map(([route, answer]): [string, Handler] => [
      route,
      (request, context) => {
        const status = failing.shift();
        if (status === undefined) return answer(request, context);
        return failure(status, request.headers["anthropic-version"] !== undefined);
      },
    ]),
  );
  const server = await startSimulator(routes);
  return {
    url: server.url,
    requests: server.requests,
    failNext: (status) => {
      failing.push(status);
    },
    close: () => server.close(),
  };
}
