import { createElement } from "react";
import { useLoaderData } from "react-router";
import { afterEach, expect, it } from "vitest";
import { closeApp, mountRouted } from "../test/support/app";

afterEach(closeApp);

const Page = () => createElement("h1", null, useLoaderData<string>());

it("draws the page although its loader is still fetching code when the route's own has arrived", async () => {
  const { host } = await mountRouted(
    [
      {
        path: "/",
        loader: async () => (await import("../test/support/slow-load")).heading,
        lazy: async () => ({ Component: Page }),
        hydrateFallbackElement: createElement("p", null, "waiting"),
      },
    ],
    "/",
  );
  expect(host.querySelector("h1")?.textContent).toBe("Arrived");
});
