import { Trans } from "@lingui/react/macro";
import type { RequestAnswer } from "@shoutory/core/approval/view-model";
import { Link } from "react-router";
import { keyWords } from "../../../i18n/reason-words";
import { nameList } from "../../../ui/dir-text";

// A held target is not sent by an approval, whatever its time: the hold has to be settled on the post. An approved
// edit or delete is admitted at once, whatever holds there are.
export function HeldNote({ ws, view }: { ws: string; view: RequestAnswer }) {
  if (view.state !== "open" || (view.kind !== "publish" && view.kind !== "budget")) return null;
  const held = view.variants.filter((one) => one.held != null);
  if (held.length === 0) return null;
  const reasons = [...new Set(held.map((one) => one.held ?? ""))];
  const channels = nameList(held.map((one) => one.channel.display_name));
  return (
    <div data-testid="approval-held" className="flex flex-col items-start gap-1">
      <p>
        {reasons.map((reason) => (
          <span key={reason}>{keyWords(reason)?.message} </span>
        ))}
        {held.length === view.variants.length ? (
          <Trans id="approval.held.not_sent">Approving does not send it.</Trans>
        ) : (
          <Trans id="approval.held.not_sent_on">Approving does not send it on {channels}.</Trans>
        )}
      </p>
      <Link
        to={`/w/${ws}/posts/${view.post_id}`}
        className="min-h-6 pointer-coarse:min-h-11 text-link underline"
      >
        <Trans id="notices.open_post">Open the post</Trans>
      </Link>
    </div>
  );
}
