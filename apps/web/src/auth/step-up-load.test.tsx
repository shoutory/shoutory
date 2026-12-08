import { useState } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { byText, click, closeApp, mountRouted, refusal, settle } from "../../test/support/app";
import { ApiError, request } from "../http/client";
import { StepUpProvider, useStepUp } from "./step-up";

vi.mock("./step-up-dialog", () => {
  throw new TypeError("Failed to fetch dynamically imported module: /assets/step-up-dialog.js");
});

afterEach(closeApp);

function Probe() {
  const stepUp = useStepUp();
  const [result, setResult] = useState("");
  const run = () =>
    stepUp(() => request(z.object({ ok: z.boolean() }), "/api/v1/a", { method: "POST", body: {} })).then(
      () => setResult("ok"),
      (error: unknown) => setResult(error instanceof ApiError ? error.code : "bug"),
    );
  return (
    <>
      <button type="button" onClick={() => void run()}>
        Run
      </button>
      <output>{result}</output>
    </>
  );
}

it("a dialog whose code cannot load fails the call as a refused step-up and leaves the page in place", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(() => Promise.resolve(refusal("step_up_required", 403))),
  );
  const { host } = await mountRouted(
    [
      {
        path: "/",
        element: (
          <StepUpProvider>
            <Probe />
          </StepUpProvider>
        ),
      },
    ],
    "/",
  );
  click(byText(host, "button", "Run"));
  await settle();
  await vi.waitFor(() => expect(host.querySelector("output")?.textContent).toBe("step_up_required"));
  expect(byText(host, "button", "Run")).toBeDefined();
  expect(document.querySelector('[role="dialog"]')).toBeNull();
});
