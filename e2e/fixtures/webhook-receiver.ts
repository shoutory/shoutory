// The receiver the developer pages give, served as it is beside the simulators. A spec hands it an endpoint's secret
// over the control listener and reads back the events it verified and handled.
import { createServer, type RequestListener } from "node:http";
// @ts-expect-error: the sample is plain JavaScript a reader copies as it is, so it ships no types.
import { receiver as sample } from "../../docs/developers/webhook-receiver.mjs";

interface Handled {
  readonly id: string;
  readonly type: string;
  readonly data: unknown;
}

export interface SampleReceiver {
  readonly url: string;
  /** Adds an endpoint's secret; an event signed with any of them is taken. */
  trust(secret: string): void;
  events(): readonly Handled[];
}

const receiver = sample as (options: {
  secrets: readonly string[];
  handle: (event: Handled) => Promise<void>;
}) => RequestListener;

export function startReceiver(): Promise<SampleReceiver> {
  const secrets: string[] = [];
  const events: Handled[] = [];
  const handle = async (event: Handled) => {
    events.push(event);
  };
  const server = createServer(receiver({ secrets, handle }));
  return new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      resolve({
        url: `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`,
        trust: (secret) => secrets.push(secret),
        events: () => events,
      });
    }),
  );
}
