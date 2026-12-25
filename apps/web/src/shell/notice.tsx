import { Trans } from "@lingui/react/macro";
import { createContext, type ReactNode, useContext, useEffect, useId, useMemo, useState } from "react";
import { BACKGROUND_READ } from "../admin/causes";
import { ApiError, request } from "../http/client";
import { Banner } from "../ui/banner";
import { adminAnswer, type Notice } from "./shell-data";

const READ_EVERY_MS = 5 * 60_000;
// The longest wait a browser's timer takes; a notice may end later than that.
const LONGEST_TIMER_MS = 2_147_483_647;

const NoticeContext = createContext<{ notice: Notice; set: (notice: Notice) => void }>({
  notice: null,
  set: () => undefined,
});

/** The notice to everyone as it was last read, and how the admin who just wrote it puts it on screen. */
export const useNotice = () => useContext(NoticeContext);

// The frame is not loaded again as a person moves around, so an open tab reads the answer again by itself. A read that
// fails, an ended session among the reasons, leaves the line as it was and takes nobody off their page.
function useReadAgain(set: (notice: Notice) => void) {
  useEffect(() => {
    let current = true;
    const read = () =>
      request(adminAnswer, "/api/v1/instance/admin", BACKGROUND_READ).then(
        (answer) => {
          if (current) set(answer.notice);
        },
        (error: unknown) => {
          if (!(error instanceof ApiError)) throw error;
        },
      );
    window.addEventListener("focus", read);
    const timer = setInterval(read, READ_EVERY_MS);
    return () => {
      current = false;
      window.removeEventListener("focus", read);
      clearInterval(timer);
    };
  }, [set]);
}

export function NoticeProvider({ initial, children }: { initial: Notice; children: ReactNode }) {
  const [notice, set] = useState(initial);
  useEffect(() => set(initial), [initial]);
  useReadAgain(set);
  const value = useMemo(() => ({ notice, set }), [notice]);
  return <NoticeContext value={value}>{children}</NoticeContext>;
}

/** The notice while its end has not come; the screen changes at that moment by itself. */
export function useUntilItsEnd(notice: Notice): Notice {
  const [turn, setTurn] = useState(0);
  useEffect(() => {
    void turn;
    if (notice === null) return;
    const left = Date.parse(notice.ends_at) - Date.now();
    if (left <= 0) return;
    const timer = setTimeout(() => setTurn((now) => now + 1), Math.min(left, LONGEST_TIMER_MS));
    return () => clearTimeout(timer);
  }, [notice, turn]);
  return notice !== null && Date.parse(notice.ends_at) > Date.now() ? notice : null;
}

/** One line at the top of every page of the app, in the words the admin wrote. */
export function NoticeLine() {
  const notice = useUntilItsEnd(useNotice().notice);
  const label = useId();
  if (notice === null) return null;
  return (
    <section aria-labelledby={label} data-testid="instance-notice">
      <Banner tone="info" announce={false}>
        <p className="flex flex-wrap gap-x-3">
          <span id={label} className="font-medium">
            <Trans id="shell.notice.label">Notice</Trans>
          </span>
          {/* The admin's words read in their own direction, whatever the page's. */}
          <span dir="auto" className="min-w-0 wrap-anywhere">
            {notice.text}
          </span>
        </p>
      </Banner>
    </section>
  );
}
