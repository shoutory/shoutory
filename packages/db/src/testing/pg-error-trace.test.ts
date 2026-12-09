import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it } from "vitest";
import { traceUnlistenedErrors } from "./pg-error-trace.js";

// A stand-in with the shape the real classes have: an emitter whose constructor assigns a field first.
class Connection extends EventEmitter {
  declare field: string;
  constructor() {
    super();
    this.field = "set";
  }
}

describe("traceUnlistenedErrors", () => {
  let restore = (): void => undefined;
  afterEach(() => restore());

  it("rethrows an error emitted with no listener, with the stack of where the emitter was made", () => {
    restore = traceUnlistenedErrors([[Connection, "field"]]);
    const made = (): Connection => new Connection();
    const lost = made();
    expect(() => lost.emit("error", new Error("terminating connection"))).toThrow(
      /terminating connection[\s\S]*constructed at[\s\S]*made[\s\S]*pg-error-trace\.test/,
    );
    expect(lost.field).toBe("set");
  });

  it("leaves an error with a listener, and every other event, exactly as it was", () => {
    restore = traceUnlistenedErrors([[Connection, "field"]]);
    const heard: Error[] = [];
    const watched = new Connection();
    watched.on("error", (error) => heard.push(error));
    const error = new Error("handled");
    expect(watched.emit("error", error)).toBe(true);
    expect(heard).toEqual([error]);
    expect(error.message).toBe("handled");
    expect(watched.emit("end")).toBe(false);
  });

  it("stops tracing when it is undone", () => {
    traceUnlistenedErrors([[Connection, "field"]])();
    const plain = new Error("plain");
    expect(() => new Connection().emit("error", plain)).toThrow("plain");
    expect(plain.message).toBe("plain");
  });
});
