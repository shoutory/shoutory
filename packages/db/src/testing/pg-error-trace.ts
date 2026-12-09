import type { EventEmitter } from "node:events";

/** An emitter class, and the field its constructor assigns first (the instance is tagged at that assignment). */
export type TracedClass = readonly [{ prototype: EventEmitter }, string];

const madeAt = new WeakMap<object, string>();
const patched = new WeakSet<object>();

function tagOnConstruction(prototype: object, field: string): void {
  Object.defineProperty(prototype, field, {
    configurable: true,
    get: () => undefined,
    set(this: object, value: unknown) {
      madeAt.set(this, new Error("constructed").stack ?? "");
      Object.defineProperty(this, field, { value, writable: true, configurable: true, enumerable: true });
    },
  });
}

function addStackOnUnheardError(prototype: EventEmitter): void {
  const emit = prototype.emit;
  prototype.emit = function (this: EventEmitter, event: string | symbol, ...args: unknown[]): boolean {
    const [error] = args;
    if (event === "error" && error instanceof Error && this.listenerCount("error") === 0) {
      error.message += `\nthe emitter that sent it was constructed at:\n${madeAt.get(this) ?? "(not recorded)"}`;
    }
    return emit.call(this, event, ...args);
  };
}

/**
 * A diagnostic for the integration tests: an `'error'` event nobody listens for is thrown as an uncaught exception that says
 * nothing of which client it came from. With this installed, such an error carries the stack of where its emitter was made.
 * It still throws and changes nothing else. Returns the function that removes it.
 */
export function traceUnlistenedErrors(classes: readonly TracedClass[]): () => void {
  const undo: Array<() => void> = [];
  for (const [{ prototype }, field] of classes) {
    if (patched.has(prototype)) continue;
    patched.add(prototype);
    tagOnConstruction(prototype, field);
    addStackOnUnheardError(prototype);
    undo.push(() => {
      Reflect.deleteProperty(prototype, field);
      Reflect.deleteProperty(prototype, "emit");
      patched.delete(prototype);
    });
  }
  return () => {
    for (const remove of undo) remove();
  };
}
