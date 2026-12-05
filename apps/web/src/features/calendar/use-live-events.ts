import { useEffect, useRef } from "react";
import { useLiveStream } from "../../live/live-stream";

/**
 * Keeps the calendar current from the workspace's event stream, which the shell holds once for the whole tab. A change
 * asks for the range again (the event holds ids and a state, not what to draw), and so does a reset, the window coming
 * back, the network returning and, while the stream is lost, the poll. `stale` says the stream is lost. Leaving the
 * screen stops asking; the stream itself stays for the other screens that follow it.
 */
export function useLiveEvents(onRefetch: () => void): { stale: boolean } {
  const live = useLiveStream();
  const refetch = useRef(onRefetch);
  refetch.current = onRefetch;
  const { subscribe } = live;
  useEffect(() => {
    const again = () => refetch.current();
    return subscribe({ changed: again, refetch: again });
  }, [subscribe]);
  return { stale: live.stale };
}
