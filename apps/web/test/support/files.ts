import { act } from "react";

/** Waits for what a file's own digest, finished outside the microtask queue, leads to. */
export async function until(met: () => boolean) {
  for (let turn = 0; turn < 500 && !met(); turn += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
  }
}

export async function choose(host: HTMLElement, names: string[]) {
  const input = host.querySelector<HTMLInputElement>('input[type="file"]');
  if (!input) throw new Error("the screen takes no file");
  const files = names.map((name) => new File([name], name, { type: "image/png" }));
  Object.defineProperty(input, "files", { value: files, configurable: true });
  await act(async () => {
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
}
