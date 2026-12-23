const shown = (...operation: string[]) => ({ show: { operation } });

const field = (displayName: string, name: string, operations: string[], extra: object = {}) => ({
  displayName,
  name,
  type: "string",
  default: "",
  required: true,
  displayOptions: shown(...operations),
  ...extra,
});

export const PROPERTIES = [
  {
    displayName: "Operation",
    name: "operation",
    type: "options",
    noDataExpression: true,
    default: "createDraft",
    options: [
      { name: "Create Draft", value: "createDraft", action: "Create a draft" },
      { name: "Publish", value: "publish", action: "Publish a post now" },
      { name: "Resume Thread", value: "resumeThread", action: "Resume a partly published thread" },
      { name: "Schedule", value: "schedule", action: "Schedule a post" },
    ],
  },
  field("Post ID", "postId", ["schedule", "publish", "resumeThread"]),
  field("Channel ID", "channelId", ["createDraft", "resumeThread"]),
  field("Text", "text", ["createDraft"], { typeOptions: { rows: 4 } }),
  field("Time", "localDue", ["schedule"], {
    placeholder: "2027-01-05T09:00",
    description: "The wall time in the time zone below",
  }),
  field("Time Zone", "timeZone", ["schedule"], { default: "UTC", placeholder: "Europe/Berlin" }),
  {
    displayName: "Repeat Key",
    name: "repeatKey",
    type: "string",
    default: "",
    description: "A run with the same input does nothing new. Change this to do it a second time.",
  },
];
