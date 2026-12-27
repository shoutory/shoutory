import type { MessageDescriptor } from "@lingui/core";
import { msg } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import { IMPORT_LIMITS } from "@shoutory/core/import/columns";
import { type ReactNode, useContext } from "react";
import type { ApiError } from "../../http/client";
import { ChannelNames, type ImportIssue } from "./import-data";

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
  file_too_many_rows: {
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
  import_wrong_state: {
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

type Sentence = (issue: ImportIssue, channel: string) => MessageDescriptor;

const urlsPerRow = IMPORT_LIMITS.urlsPerRow;

// One sentence for each reason a row is refused; a sentence may name the column, the form, the channel or the limit.
const SENTENCES: Readonly<Record<string, Sentence>> = {
  channels_required: () => msg({ id: "import.row.channels_required", message: "Name at least one channel." }),
  unknown_channel: () =>
    msg({ id: "import.row.unknown_channel", message: "A channel id is not in this workspace." }),
  channel_not_connected: () =>
    msg({
      id: "import.row.channel_not_connected",
      message: "A channel is not connected. Reconnect it first.",
    }),
  duplicate_channel: () => msg({ id: "import.row.duplicate_channel", message: "A channel is named twice." }),
  bad_date: ({ form = "" }) => msg({ id: "import.row.bad_date", message: `Write the date as ${form}.` }),
  bad_time: ({ form = "" }) => msg({ id: "import.row.bad_time", message: `Write the time as ${form}.` }),
  bad_zone: () => msg({ id: "import.row.bad_zone", message: "The time zone name is not valid." }),
  invalid_zone: () => msg({ id: "import.row.bad_zone", message: "The time zone name is not valid." }),
  bad_fold: () => msg({ id: "import.row.bad_fold", message: "Write earlier or later, or leave it empty." }),
  text_has_nul: () =>
    msg({ id: "import.row.text_has_nul", message: "The text holds a character that cannot be stored." }),
  unknown_media: () =>
    msg({ id: "import.row.unknown_media", message: "A file id is not in this workspace's library." }),
  media_unavailable: () =>
    msg({ id: "import.row.media_unavailable", message: "A file of this row cannot be used any more." }),
  mixed_media: () => msg({ id: "import.row.mixed_media", message: "A post cannot mix images and videos." }),
  unknown_label: () => msg({ id: "import.row.unknown_label", message: "A label name does not exist." }),
  too_many_labels: () =>
    msg({ id: "import.row.too_many_labels", message: "A row can name at most 10 labels." }),
  unknown_campaign: () =>
    msg({ id: "import.row.unknown_campaign", message: "The campaign name does not exist." }),
  campaign_archived: () => msg({ id: "import.row.campaign_archived", message: "The campaign is archived." }),
  in_the_past: () => msg({ id: "import.row.in_the_past", message: "This time has already passed." }),
  local_time_nonexistent: () =>
    msg({
      id: "import.row.nonexistent",
      message: "This time does not exist on that day, because the clocks skip it.",
    }),
  local_time_ambiguous: () =>
    msg({
      id: "import.row.ambiguous",
      message: "This time happens twice on that day. Write earlier or later in the fold column.",
    }),
  text_too_long: () =>
    msg({ id: "import.row.text_too_long", message: "The text is longer than a channel allows." }),
  text_empty: () => msg({ id: "import.row.text_empty", message: "The post has no text and no file." }),
  post_type_unsupported: () =>
    msg({ id: "import.row.type_unsupported", message: "A channel does not take this kind of post." }),
  media_too_many: ({ limit }, channel) =>
    limit === undefined || channel === ""
      ? msg({ id: "import.row.media_too_many", message: "A channel takes fewer files than this row names." })
      : msg({
          id: "import.row.media_too_many_named",
          message: `${channel} takes at most ${limit} files in a post, and this row names more.`,
        }),
  media_too_large: () =>
    msg({
      id: "import.row.media_too_large",
      message: "The files of this row are too large together for a channel.",
    }),
  media_too_long: () =>
    msg({ id: "import.row.media_too_long", message: "The alt text is longer than a channel allows." }),
  settings_undeclared: ({ column }) =>
    msg({
      id: "import.row.settings_undeclared",
      message: `${column} is not a setting the channel takes. Remove the column or leave the cell empty.`,
    }),
  settings_type: ({ column, allowed }) =>
    allowed
      ? msg({
          id: "import.row.settings_type_allowed",
          message: `The value in ${column} must be one of: ${allowed.join(", ")}.`,
        })
      : msg({
          id: "import.row.settings_type",
          message: `The value in ${column} does not fit this setting. Write true or false for a yes-or-no setting and a whole number for a number setting.`,
        }),
  provider_unavailable: () =>
    msg({ id: "import.row.provider_unavailable", message: "A channel cannot be used right now." }),
  set_a_schedule_or_write_the_date: () =>
    msg({
      id: "import.row.set_a_schedule_or_write_the_date",
      message:
        "No queue holds all the channels of this row. Write a date and time, or set up a queue for them.",
    }),
  queue_choice_required: () =>
    msg({
      id: "import.row.queue_choice_required",
      message: "More than one queue holds these channels. Write a date and time for this row.",
    }),
  no_free_slot: () =>
    msg({
      id: "import.row.no_free_slot",
      message: "The queue has no free slot in the next year. Write a date and time.",
    }),
  too_many_media_urls: () =>
    msg({
      id: "import.row.too_many_media_urls",
      message: `A row can name at most ${urlsPerRow} links to files.`,
    }),
  address_not_allowed: () =>
    msg({
      id: "import.row.address_not_allowed",
      message: "A link points to an address this server may not fetch.",
    }),
  fetching_off: () =>
    msg({
      id: "import.row.fetching_off",
      message: "This server does not fetch links. Remove the links or add the files yourself.",
    }),
  fetch_failed: () => msg({ id: "import.row.fetch_failed", message: "A link could not be fetched." }),
  fetch_timeout: () => msg({ id: "import.row.fetch_timeout", message: "A link took too long to answer." }),
  media_fetch_failed: () =>
    msg({
      id: "import.row.media_fetch_failed",
      message: "The files of this row were not ready in time. Upload the file again to fetch them again.",
    }),
  too_large: () => msg({ id: "import.row.too_large", message: "A linked file is too large." }),
  unsupported_type: () =>
    msg({ id: "import.row.unsupported_type", message: "A link does not lead to an image or a video." }),
  heic_unsupported: () =>
    msg({
      id: "import.row.heic_unsupported",
      message: "A linked file is a HEIC photo. Convert it to JPEG or PNG.",
    }),
  storage_full: () =>
    msg({ id: "import.row.storage_full", message: "The workspace has no room left for the linked files." }),
  pending_uploads_full: () =>
    msg({ id: "import.row.pending_uploads_full", message: "Too many files are waiting. Try again later." }),
  budget_exceeded: () =>
    msg({
      id: "import.row.budget_exceeded",
      message: "This file already fetched the most linked data it may.",
    }),
  library_edit_required: () =>
    msg({
      id: "import.row.library_edit_required",
      message: "Your role cannot add files to the library, so links are not fetched.",
    }),
  text_or_media_required: () =>
    msg({ id: "import.row.text_or_media_required", message: "Write some text or name a file." }),
  no_eligible_approver: () =>
    msg({
      id: "import.row.no_eligible_approver",
      message: "No one but you can approve this post. Change the approval steps and import the row again.",
    }),
};

const GENERAL = msg({ id: "import.row.not_importable", message: "This row cannot be imported." });

/** The sentence for one refused row, in the language of the screen: what the table and the error file both say. */
export function useRowWords(): (issue: ImportIssue) => string {
  const { i18n } = useLingui();
  const names = useContext(ChannelNames);
  return (issue) => {
    const say = Object.hasOwn(SENTENCES, issue.reason) ? SENTENCES[issue.reason] : undefined;
    return i18n._(say ? say(issue, names.get(issue.channel_id ?? "") ?? "") : GENERAL);
  };
}

/** The words for one reason a row was refused; a reason the screen does not know gets the general sentence. */
export function RowReason({ issue }: { issue: ImportIssue }) {
  return useRowWords()(issue);
}
