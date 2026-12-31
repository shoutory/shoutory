import { createServer, type ServerResponse } from "node:http";
import { type EgressRequest, egressFetch } from "@shoutory/provider-sdk/egress";
import { createOperatorPolicy } from "@shoutory/provider-sdk/egress/policy";
import { listenLoopback } from "@shoutory/provider-sdk/loopback";
import sharp from "sharp";
import { png, vastPng } from "./images.js";

/** The host that serves pictures, and one whose name resolves to an address no member may reach. */
const OPEN_HOST = "pictures.example.test";
const PRIVATE_HOST = "inside.example.test";

type Answer = (res: ServerResponse) => void;

export const serve =
  (body: Buffer | string, type: string, status = 200): Answer =>
  (res) => {
    res.writeHead(status, { "content-type": type });
    res.end(body);
  };

const redirectTo =
  (location: string): Answer =>
  (res) => {
    res.writeHead(302, { location });
    res.end();
  };

// A body that stops short of what its length said.
const cutShort =
  (body: Buffer, declared: number): Answer =>
  (res) => {
    res.writeHead(200, { "content-type": "image/png", "content-length": String(declared) });
    res.write(body, () => res.destroy());
  };

/** A picture of 1200 by 1200, large enough that a kept copy has to be smaller. */
export const goodPicture = () => png(1200, 1200);

/** A real PNG of 27 MB: noise does not compress. */
const oversized = () =>
  sharp({
    create: {
      width: 3000,
      height: 3000,
      channels: 3,
      background: "#000000",
      noise: { type: "gaussian", mean: 128, sigma: 60 },
    },
  })
    .png({ compressionLevel: 0 })
    .toBuffer();

const SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect width="64"/></svg>';

export interface PictureNet {
  /** The address of a path on the open host. */
  url(path: string): string;
  answer(path: string, how: Answer): void;
  /** The paths asked for, in order, including any on the private host that arrived. */
  readonly asked: string[];
  /** The guarded egress under the operator's policy, as a member-named address leaves. */
  egress(request: EgressRequest): ReturnType<typeof egressFetch>;
  /**
   * The network's own fetch, which may not reach a picture host: a picture address is named by the account, so it
   * leaves only through `egress`. An attempt fails and is noted in `strays`; everything else goes to `rest`.
   */
  apart(rest: typeof fetch): typeof fetch;
  readonly strays: string[];
  /** Each way a picture address can be refused, as a path already answering that way. */
  refused(): Promise<[string, string][]>;
  close(): Promise<void>;
}

/** Makes the server answer each path that must be refused, and names them. */
async function refusedAddresses(
  answer: PictureNet["answer"],
  url: (path: string, host?: string) => string,
): Promise<[string, string][]> {
  const good = await goodPicture();
  answer("/oversized.png", serve(await oversized(), "image/png"));
  answer("/page.html", serve("<html></html>", "text/html"));
  answer("/drawing.svg", serve(SVG, "image/svg+xml"));
  answer("/claims.png", serve("these bytes are not an image", "image/png"));
  answer("/short.png", cutShort(good, good.length + 5_000_000));
  answer("/turns-inward.png", redirectTo(url("/good.png", PRIVATE_HOST)));
  answer("/moved.png", redirectTo(url("/good.png")));
  answer("/vast.png", serve(vastPng(10_000, 10_000), "image/png"));
  return [
    ["a redirect to a good public picture", url("/moved.png")],
    ["a small file of enormous dimensions", url("/vast.png")],
    ["an oversized one", url("/oversized.png")],
    ["a page", url("/page.html")],
    ["an SVG", url("/drawing.svg")],
    ["bytes that only claim to be an image", url("/claims.png")],
    ["a body shorter than its declared length", url("/short.png")],
    ["a redirect to a private address", url("/turns-inward.png")],
    ["a private address", url("/good.png", PRIVATE_HOST)],
  ];
}

export async function pictureNet(): Promise<PictureNet> {
  const answers = new Map<string, Answer>();
  const asked: string[] = [];
  const server = createServer((req, res) => {
    const path = (req.url ?? "").split("?")[0] ?? "";
    asked.push(path);
    (answers.get(path) ?? serve("not here", "text/plain", 404))(res);
  });
  const port = await listenLoopback(server);
  const operator = createOperatorPolicy({
    allowCidrs: ["127.0.0.0/8"],
    schemes: ["http:"],
    ports: [port],
    lookup: async (host) => [{ address: host === PRIVATE_HOST ? "10.0.0.1" : "127.0.0.1", family: 4 }],
  });
  const egress = (request: EgressRequest) =>
    egressFetch(request, { request: { kind: "user_url" }, operator });
  const strays: string[] = [];
  const url = (path: string, host = OPEN_HOST) => `http://${host}:${port}${path}`;
  const answer = (path: string, how: Answer) => void answers.set(path, how);
  return {
    url: (path) => url(path),
    answer,
    asked,
    egress,
    apart: (rest) => async (input, init) => {
      const address = input instanceof Request ? input.url : String(input);
      const { hostname } = new URL(address);
      if (hostname !== OPEN_HOST && hostname !== PRIVATE_HOST) return rest(input, init);
      strays.push(address);
      throw new Error("a picture address was asked for by the network's own fetch");
    },
    strays,
    refused: () => refusedAddresses(answer, url),
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
