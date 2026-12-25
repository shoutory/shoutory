import { Trans } from "@lingui/react/macro";
import { Bytes, Count, Duration, type Fact, Facts } from "./monitoring-figures";
import type { PlatformNumbers } from "./platform-numbers-answer";
import { Block } from "./platform-numbers-blocks";

export function Organizations({ organizations }: { organizations: PlatformNumbers["organizations"] }) {
  return (
    <Block name="organizations" title={<Trans id="admin.numbers.organizations">Organizations</Trans>}>
      <Facts
        items={[
          [
            "active",
            <Trans key="active" id="admin.numbers.active">
              Active
            </Trans>,
            <Count key="active" value={organizations.active} />,
          ],
          [
            "idle",
            <Trans key="idle" id="admin.numbers.idle">
              Idle
            </Trans>,
            <Count key="idle" value={organizations.idle} />,
          ],
        ]}
      />
      <p className="text-sm text-text-muted">
        <Trans id="admin.numbers.active_means">
          Active: at least one post was published in the time shown, in full, in part, or as recorded by a
          person.
        </Trans>
      </p>
    </Block>
  );
}

// What was made in the time shown, left out where the time shown is all of it.
function madeFacts({ people, workspaces, channels }: PlatformNumbers): Fact[] {
  const made = [
    [
      "new_people",
      <Trans key="people" id="admin.numbers.new_people">
        New people
      </Trans>,
      people.new,
    ],
    [
      "new_workspaces",
      <Trans key="workspaces" id="admin.numbers.new_workspaces">
        New workspaces
      </Trans>,
      workspaces.new,
    ],
    [
      "new_channels",
      <Trans key="channels" id="admin.numbers.new_channels">
        New channels
      </Trans>,
      channels.new,
    ],
  ] as const;
  return made.flatMap(([key, label, total]) =>
    total === null ? [] : [[key, label, <Count key={key} value={total} />] as const],
  );
}

function presentFacts(numbers: PlatformNumbers): Fact[] {
  return [
    [
      "people",
      <Trans key="people" id="admin.numbers.people">
        People
      </Trans>,
      <Count key="people" value={numbers.people.total} />,
    ],
    [
      "workspaces",
      <Trans key="workspaces" id="admin.numbers.workspaces">
        Workspaces
      </Trans>,
      <Count key="workspaces" value={numbers.workspaces.total} />,
    ],
    [
      "channels",
      <Trans key="channels" id="admin.numbers.channels">
        Channels
      </Trans>,
      <Count key="channels" value={numbers.channels.total} />,
    ],
    [
      "reconnect",
      <Trans key="reconnect" id="admin.numbers.reconnect">
        Channels to reconnect
      </Trans>,
      <Count key="reconnect" value={numbers.channels_to_reconnect} />,
    ],
    [
      "scheduled",
      <Trans key="scheduled" id="admin.numbers.scheduled">
        Scheduled ahead
      </Trans>,
      <Count key="scheduled" value={numbers.scheduled} />,
    ],
    [
      "files",
      <Trans key="files" id="admin.numbers.files">
        Files
      </Trans>,
      <Count key="files" value={numbers.files} />,
    ],
    [
      "bytes",
      <Trans key="bytes" id="admin.numbers.storage">
        Storage used
      </Trans>,
      <Bytes key="bytes" value={numbers.stored_bytes} />,
    ],
  ];
}

export function Present({ numbers }: { numbers: PlatformNumbers }) {
  return (
    <Block name="now" title={<Trans id="admin.numbers.now">On the server now</Trans>}>
      <Facts items={presentFacts(numbers)} />
    </Block>
  );
}

export function Made({ numbers }: { numbers: PlatformNumbers }) {
  const made = madeFacts(numbers);
  if (made.length === 0) return null;
  return (
    <Block name="new" title={<Trans id="admin.numbers.new">New in the time shown</Trans>}>
      <Facts items={made} />
    </Block>
  );
}

export function FirstPost({ first }: { first: PlatformNumbers["first_post"] }) {
  return (
    <Block name="first-post" title={<Trans id="admin.numbers.first_post">First post</Trans>}>
      <Facts
        items={[
          [
            "organizations",
            <Trans key="organizations" id="admin.numbers.first_post_organizations">
              Organizations with a first post confirmed by the network
            </Trans>,
            <Count key="organizations" value={first.organizations} />,
          ],
          [
            "median",
            <Trans key="median" id="admin.numbers.first_post_median">
              Median time from a new organization to that post
            </Trans>,
            <Duration key="median" seconds={first.median_seconds} />,
          ],
        ]}
      />
      <p className="text-sm text-text-muted">
        <Trans id="admin.numbers.first_post_means">
          A post is confirmed when it is read back from the network. A network that cannot be read back
          confirms none.
        </Trans>
      </p>
    </Block>
  );
}
