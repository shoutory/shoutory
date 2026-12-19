export const IMPORT_LIMITS = {
  rows: 500,
  bytes: 2 * 1024 * 1024,
  openJobs: 10,
  recordChars: 16384,
  labelsPerRow: 10,
  /** Public media links a row may name: the most files any built-in network takes in one post. */
  urlsPerRow: 10,
  /** What one job may fetch in all. */
  jobFetchBytes: 2 * 1024 * 1024 * 1024,
  /** Fetches of one job that run at once. */
  jobFetches: 2,
} as const;

export const REQUIRED_COLUMNS = ["channels"] as const;
export const OPTIONAL_COLUMNS = [
  "local_date",
  "local_time",
  "text",
  "time_zone",
  "fold",
  "media_ids",
  "labels",
  "campaign",
  "link",
  "title",
  "alt_text",
  "first_comment",
  "media_urls",
] as const;
export const COLUMNS = [...REQUIRED_COLUMNS, ...OPTIONAL_COLUMNS] as const;
export type Column = (typeof COLUMNS)[number];
export type SettingColumn = `setting.${string}`;
export type Cells = Record<Column, string> & Partial<Record<SettingColumn, string>>;

const SETTING_COLUMN = /^setting\.[a-z][a-z0-9_]{0,39}$/;
export const isSettingColumn = (name: string): name is SettingColumn => SETTING_COLUMN.test(name);
