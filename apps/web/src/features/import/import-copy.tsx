import { Trans } from "@lingui/react/macro";
import type { ReactNode } from "react";
import type { ApiError } from "../../http/client";

// Why a file was not taken, from the server's refusal (or from the browser, before anything was sent).
export interface FileFailure {
  reason: string;
  /** The job of the same file uploaded earlier. */
  earlier: string | undefined;
  /** The columns the header got wrong, and the columns a header may hold. */
  columns: readonly string[];
  expected: readonly string[];
}

const NONE: readonly string[] = [];
const textsOf = (list: readonly unknown[] | undefined): readonly string[] =>
  (list ?? NONE).filter((one): one is string => typeof one === "string");

export function failureOf(error: ApiError): FileFailure {
  let reason = error.details?.reason ?? "failed";
  if (error.code === "network") reason = "offline";
  else if (error.code === "payload_too_large") reason = "too_large";
  else if (error.details?.reason === undefined && error.code === "too_many_requests") reason = "busy";
  return {
    reason,
    earlier: error.details?.job_id,
    columns: textsOf(error.lists?.columns),
    expected: textsOf(error.lists?.expected),
  };
}

export interface Words {
  what: ReactNode;
  meaning: ReactNode;
}

const NOT_READ: Words = {
  what: <Trans id="import.file.failed.what">We could not take this file</Trans>,
  meaning: <Trans id="import.file.failed.meaning">Nothing was imported. Try again.</Trans>,
};
const HEADER: Words = {
  what: <Trans id="import.file.header.what">The first row does not match the template</Trans>,
  meaning: (
    <Trans id="import.file.header.meaning">
      Nothing was imported. Use the column names of the template, once each, and keep the required ones.
    </Trans>
  ),
};

export const FILE_WORDS: Readonly<Record<string, Words>> = {
  not_utf8: {
    what: <Trans id="import.file.not_utf8.what">This file is not UTF-8</Trans>,
    meaning: (
      <Trans id="import.file.not_utf8.meaning">
        Nothing was imported. Save it as CSV UTF-8 and upload it again. In Excel choose Save As, then CSV
        UTF-8. In Google Sheets choose Download, then Comma-separated values.
      </Trans>
    ),
  },
  contains_nul: {
    what: <Trans id="import.file.nul.what">This file holds a character that cannot be read</Trans>,
    meaning: (
      <Trans id="import.file.nul.meaning">
        Nothing was imported. Save the file again as CSV UTF-8 from a spreadsheet and upload it again.
      </Trans>
    ),
  },
  malformed_csv: {
    what: <Trans id="import.file.malformed.what">This is not a valid CSV file</Trans>,
    meaning: (
      <Trans id="import.file.malformed.meaning">
        Nothing was imported. A quote or the number of cells in a row is wrong. Open the file in a
        spreadsheet, save it as CSV UTF-8 and upload it again.
      </Trans>
    ),
  },
  too_many_rows: {
    what: <Trans id="import.file.rows.what">This file has too many rows</Trans>,
    meaning: (
      <Trans id="import.file.rows.meaning">
        Nothing was imported. A file may hold up to 500 rows. Split it and upload the parts one at a time.
      </Trans>
    ),
  },
  no_rows: {
    what: <Trans id="import.file.no_rows.what">This file has no rows</Trans>,
    meaning: (
      <Trans id="import.file.no_rows.meaning">
        Nothing was imported. Add a row under the first row and upload the file again.
      </Trans>
    ),
  },
  record_too_large: {
    what: <Trans id="import.file.record.what">A row of this file is too large</Trans>,
    meaning: (
      <Trans id="import.file.record.meaning">
        Nothing was imported. Shorten the text of the longest row, or remove special characters from it, and
        upload the file again.
      </Trans>
    ),
  },
  too_large: {
    what: <Trans id="import.file.large.what">This file is too large</Trans>,
    meaning: (
      <Trans id="import.file.large.meaning">
        Nothing was imported. A file may be up to 2 MB. Split it and upload the parts one at a time.
      </Trans>
    ),
  },
  duplicate_file: {
    what: <Trans id="import.file.duplicate.what">This file was already uploaded</Trans>,
    meaning: (
      <Trans id="import.file.duplicate.meaning">
        Nothing new was imported. Open the earlier import to go on with it, or change the file and upload it
        again.
      </Trans>
    ),
  },
  open_job_cap: {
    what: <Trans id="import.file.cap.what">Too many imports are open</Trans>,
    meaning: (
      <Trans id="import.file.cap.meaning">
        Nothing was imported. A workspace keeps up to 10 imports that are not finished. Finish or cancel an
        open import, or wait 24 hours after its last change, then upload again.
      </Trans>
    ),
  },
  busy: {
    what: <Trans id="import.file.busy.what">Other files are being read right now</Trans>,
    meaning: <Trans id="import.file.busy.meaning">Nothing was imported. Try again in a moment.</Trans>,
  },
  offline: {
    what: <Trans id="import.file.offline.what">The server cannot be reached</Trans>,
    meaning: (
      <Trans id="import.file.offline.meaning">
        Nothing was sent. Check your connection and choose the file again.
      </Trans>
    ),
  },
  wrong_state: {
    what: <Trans id="import.file.started.what">This import was already started</Trans>,
    meaning: (
      <Trans id="import.file.started.meaning">
        It can no longer be reviewed. Change the file and upload it again.
      </Trans>
    ),
  },
  no_known_column: HEADER,
  missing_column: HEADER,
  unknown_column: HEADER,
  repeated_column: HEADER,
  failed: NOT_READ,
};

const ROW_WORDS: Readonly<Record<string, (form: string) => ReactNode>> = {
  channels_required: () => <Trans id="import.row.channels_required">Name at least one channel.</Trans>,
  unknown_channel: () => (
    <Trans id="import.row.unknown_channel">A channel id is not in this workspace.</Trans>
  ),
  channel_not_connected: () => (
    <Trans id="import.row.channel_not_connected">A channel is not connected. Reconnect it first.</Trans>
  ),
  duplicate_channel: () => <Trans id="import.row.duplicate_channel">A channel is named twice.</Trans>,
  bad_date: (form) => <Trans id="import.row.bad_date">Write the date as {form}.</Trans>,
  bad_time: (form) => <Trans id="import.row.bad_time">Write the time as {form}.</Trans>,
  bad_zone: () => <Trans id="import.row.bad_zone">The time zone name is not valid.</Trans>,
  invalid_zone: () => <Trans id="import.row.bad_zone">The time zone name is not valid.</Trans>,
  bad_fold: () => <Trans id="import.row.bad_fold">Write earlier or later, or leave it empty.</Trans>,
  text_has_nul: () => (
    <Trans id="import.row.text_has_nul">The text holds a character that cannot be stored.</Trans>
  ),
  unknown_media: () => (
    <Trans id="import.row.unknown_media">A file id is not in this workspace's library.</Trans>
  ),
  media_unavailable: () => (
    <Trans id="import.row.media_unavailable">A file of this row cannot be used any more.</Trans>
  ),
  mixed_media: () => <Trans id="import.row.mixed_media">A post cannot mix images and videos.</Trans>,
  unknown_label: () => <Trans id="import.row.unknown_label">A label name does not exist.</Trans>,
  too_many_labels: () => <Trans id="import.row.too_many_labels">A row can name at most 10 labels.</Trans>,
  unknown_campaign: () => <Trans id="import.row.unknown_campaign">The campaign name does not exist.</Trans>,
  campaign_archived: () => <Trans id="import.row.campaign_archived">The campaign is archived.</Trans>,
  in_the_past: () => <Trans id="import.row.in_the_past">This time has already passed.</Trans>,
  local_time_nonexistent: () => (
    <Trans id="import.row.nonexistent">
      This time does not exist on that day, because the clocks skip it.
    </Trans>
  ),
  local_time_ambiguous: () => (
    <Trans id="import.row.ambiguous">
      This time happens twice on that day. Write earlier or later in the fold column.
    </Trans>
  ),
  text_too_long: () => <Trans id="import.row.text_too_long">The text is longer than a channel allows.</Trans>,
  text_empty: () => <Trans id="import.row.text_empty">The post has no text and no file.</Trans>,
  post_type_unsupported: () => (
    <Trans id="import.row.type_unsupported">A channel does not take this kind of post.</Trans>
  ),
  media_too_many: () => (
    <Trans id="import.row.media_too_many">A channel takes fewer files than this row names.</Trans>
  ),
  provider_unavailable: () => (
    <Trans id="import.row.provider_unavailable">A channel cannot be used right now.</Trans>
  ),
  set_a_schedule_or_write_the_date: () => (
    <Trans id="import.row.set_a_schedule_or_write_the_date">
      No queue holds all the channels of this row. Write a date and time, or set up a queue for them.
    </Trans>
  ),
  queue_choice_required: () => (
    <Trans id="import.row.queue_choice_required">
      More than one queue holds these channels. Write a date and time for this row.
    </Trans>
  ),
  no_free_slot: () => (
    <Trans id="import.row.no_free_slot">
      The queue has no free slot in the next year. Write a date and time.
    </Trans>
  ),
  too_many_media_urls: () => (
    <Trans id="import.row.too_many_media_urls">A row can name at most 4 links to files.</Trans>
  ),
  address_not_allowed: () => (
    <Trans id="import.row.address_not_allowed">A link points to an address this server may not fetch.</Trans>
  ),
  fetching_off: () => (
    <Trans id="import.row.fetching_off">
      This server does not fetch links. Remove the links or add the files yourself.
    </Trans>
  ),
  fetch_failed: () => <Trans id="import.row.fetch_failed">A link could not be fetched.</Trans>,
  fetch_timeout: () => <Trans id="import.row.fetch_timeout">A link took too long to answer.</Trans>,
  media_fetch_failed: () => (
    <Trans id="import.row.media_fetch_failed">
      The files of this row were not ready in time. Upload the file again to fetch them again.
    </Trans>
  ),
  too_large: () => <Trans id="import.row.too_large">A linked file is too large.</Trans>,
  unsupported_type: () => (
    <Trans id="import.row.unsupported_type">A link does not lead to an image or a video.</Trans>
  ),
  storage_full: () => (
    <Trans id="import.row.storage_full">The workspace has no room left for the linked files.</Trans>
  ),
  pending_uploads_full: () => (
    <Trans id="import.row.pending_uploads_full">Too many files are waiting. Try again later.</Trans>
  ),
  budget_exceeded: () => (
    <Trans id="import.row.budget_exceeded">This file already fetched the most linked data it may.</Trans>
  ),
  library_edit_required: () => (
    <Trans id="import.row.library_edit_required">
      Your role cannot add files to the library, so links are not fetched.
    </Trans>
  ),
  text_or_media_required: () => (
    <Trans id="import.row.text_or_media_required">Write some text or name a file.</Trans>
  ),
  no_eligible_approver: () => (
    <Trans id="import.row.no_eligible_approver">
      No one but you can approve this post. Change the approval steps and import the row again.
    </Trans>
  ),
};

/** The words for one reason a row was refused; a reason the screen does not know gets the general sentence. */
export function RowReason({ reason, form = "" }: { reason: string; form?: string | undefined }) {
  const words = Object.hasOwn(ROW_WORDS, reason) ? ROW_WORDS[reason] : undefined;
  return words ? words(form) : <Trans id="import.row.not_importable">This row cannot be imported.</Trans>;
}
