import { vi } from "vitest";

type Listener = (event: MessageEvent) => void;

/**
 * A stand-in for the browser's EventSource: it never connects on its own. A test opens it, sends events and fails it, and
 * `log` records the order in which streams were made and reads were answered.
 */
export class FakeEventSource {
  static instances: FakeEventSource[] = [];
  static log: string[] = [];
  readyState = 0;
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  private readonly listeners = new Map<string, Listener[]>();

  constructor(readonly url: string) {
    FakeEventSource.instances.push(this);
    FakeEventSource.log.push("stream");
  }

  addEventListener(type: string, listener: Listener) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }

  close() {
    this.readyState = 2;
  }

  open() {
    this.readyState = 1;
    this.onopen?.();
  }

  emit(type: string, data: unknown = {}) {
    for (const listener of this.listeners.get(type) ?? []) {
      listener(new MessageEvent(type, { data: JSON.stringify(data) }));
    }
  }

  /** The connection broke: `closed` is the browser giving up, else it is trying again. */
  fail(closed: boolean) {
    this.readyState = closed ? 2 : 0;
    this.onerror?.();
  }

  /** The streams that are still open or trying. */
  static live() {
    return FakeEventSource.instances.filter((one) => one.readyState !== 2);
  }
}

export function installEventSource(): typeof FakeEventSource {
  FakeEventSource.instances = [];
  FakeEventSource.log = [];
  vi.stubGlobal("EventSource", FakeEventSource);
  return FakeEventSource;
}
