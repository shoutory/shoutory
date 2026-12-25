import { createContext, type ReactNode, useContext, useEffect, useState } from "react";

const TICK_MS = 10_000;
/** A figure older than this is named old. */
export const OLD_SECONDS = 120;

const AgeContext = createContext<(at: string) => number>(() => 0);
const ReadAtContext = createContext<string | null>(null);

/** The seconds since a time the server gave, counted on by this page's clock since its answer arrived. */
export const useAge = () => useContext(AgeContext);

/** The server's time when it gave the answer the page shows. */
export const useReadAt = () => useContext(ReadAtContext);

// The server's time and the arrival of its answer, so that a clock set wrong on this computer changes no age.
export function PageClock(props: { serverNow: string; receivedAt: number; children: ReactNode }) {
  const { serverNow, receivedAt, children } = props;
  const [now, setNow] = useState(receivedAt);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), TICK_MS);
    return () => clearInterval(timer);
  }, []);
  const age = (at: string) => (Date.parse(serverNow) - Date.parse(at) + Math.max(0, now - receivedAt)) / 1000;
  return (
    <ReadAtContext value={serverNow}>
      <AgeContext value={age}>{children}</AgeContext>
    </ReadAtContext>
  );
}
