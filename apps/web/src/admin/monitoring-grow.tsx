import { Trans } from "@lingui/react/macro";
import { type ReactNode, useId, useState } from "react";
import { Button } from "../ui/button";
import { DirText } from "../ui/dir-text";
import { put } from "./copy-diagnostics";
import type { Grow, GrowStep, Monitoring, Server } from "./monitoring-answer";
import { Bytes, Section } from "./monitoring-figures";
import { Blocked, Now, STEP_WORDS, SUGGESTED, TIGHT_WORDS } from "./monitoring-grow-words";
import { Memory, Processor } from "./monitoring-server-row";

const GUIDE = "https://github.com/shoutory/shoutory/blob/main/docs/self-host/scaling.md";
const COMMAND = "docker compose up -d";

const Code = ({ text }: { text: string }) => (
  <pre
    dir="ltr"
    className="overflow-x-auto rounded-md bg-surface p-2 text-sm whitespace-pre-wrap wrap-anywhere"
  >
    <code>{text}</code>
  </pre>
);

// A link that stands alone is as tall as a finger or a pointer needs.
const GuideLink = ({ href, children }: { href: string; children: ReactNode }) => (
  <a
    href={href}
    target="_blank"
    rel="noreferrer"
    className="min-h-6 pointer-coarse:min-h-11 self-start text-link underline"
  >
    {children}
  </a>
);

// The page only shows the lines: a person puts them in place and runs the command.
function Lines({ lines, about }: { lines: string[]; about: string }) {
  const [copied, setCopied] = useState<boolean | null>(null);
  const text = lines.join("\n");
  const file = <DirText dir="ltr">docker/.env</DirText>;
  const folder = <DirText dir="ltr">docker</DirText>;
  return (
    <div className="flex flex-col items-start gap-2">
      <p>
        <Trans id="admin.grow.put">Put this in {file}:</Trans>
      </p>
      <Code text={text} />
      <Button
        aria-describedby={about}
        className="bg-surface text-text"
        onPress={() => void put(text).then(setCopied)}
      >
        <Trans id="admin.grow.copy">Copy</Trans>
      </Button>
      <p role="status" className="empty:hidden">
        {copied === true ? <Trans id="admin.grow.copied">Copied.</Trans> : null}
        {copied === false ? (
          <Trans id="admin.grow.copy_by_hand">
            The browser did not copy it. Select the text and copy it.
          </Trans>
        ) : null}
      </p>
      <p>
        <Trans id="admin.grow.run">Then run this in the {folder} folder:</Trans>
      </p>
      <Code text={COMMAND} />
    </div>
  );
}

interface Here {
  readonly servers: Monitoring["copies"]["list"];
  readonly databases: Monitoring["databases"]["list"];
}

const share = (used: number | null, of: number | null) => (used === null || of === null ? 0 : used / of);
const fullness = ({ cpu, memory }: Server) =>
  Math.max(share(cpu.used, cpu.allowed), share(memory.peak, memory.limit ?? memory.machine));

// The running server with the least room left, of processors or of memory.
function TightestServer({ servers }: { servers: Here["servers"] }) {
  const running = (servers ?? []).filter((server) => server.state === "running");
  const [server] = running.sort((a, b) => fullness(b) - fullness(a));
  if (!server) return null;
  const name = <DirText>{server.name ?? server.id.slice(-4)}</DirText>;
  const cores = <Processor {...server.cpu} />;
  const memory = <Memory {...server.memory} />;
  return (
    <p>
      <Trans id="admin.grow.tightest_server">
        Tightest server now: {name}, cores in use {cores}, peak memory {memory}.
      </Trans>
    </p>
  );
}

function DatabaseNow({ databases }: { databases: Here["databases"] }) {
  const database = databases?.[0];
  if (!database) return null;
  const version = <DirText dir="ltr">{database.version}</DirText>;
  const size = <Bytes value={database.size_bytes} />;
  return (
    <p>
      <Trans id="admin.grow.database_now">
        Database now: version {version}, size {size}.
      </Trans>
    </p>
  );
}

// What the step would change, as it stands now.
function PresentValue({ step, here }: { step: GrowStep; here: Here }) {
  if (step.step === "machine") return <TightestServer servers={here.servers} />;
  if (step.step === "database") return <DatabaseNow databases={here.databases} />;
  if (step.step === "s3" && step.blocked === null)
    return (
      <p>
        <Trans id="admin.grow.files_on_disk">Files are on this disk now.</Trans>
      </p>
    );
  return null;
}

// What goes with a step's lines, or stands where no line can be given.
function HowTo({ step, grow, about }: { step: GrowStep; grow: Grow; about: string }) {
  const file = <DirText dir="ltr">.env</DirText>;
  const variable = <DirText dir="ltr">SHOUTORY_WORKERS</DirText>;
  const folder = <DirText dir="ltr">docker</DirText>;
  const oneMore = step.step === "worker" && step.env === null && step.blocked === null && grow.compose;
  return (
    <>
      {step.step === "connections" && step.env !== null ? (
        <p>
          <Trans id="admin.grow.connections.compose_only">
            This line changes only the database that this compose file runs.
          </Trans>
        </p>
      ) : null}
      {step.env === null ? null : <Lines lines={step.env} about={about} />}
      {oneMore ? (
        <>
          <p>
            <Trans id="admin.grow.worker.one_more">
              To add one, raise {variable} in this machine's {file} by one, then run this in the {folder}{" "}
              folder:
            </Trans>
          </p>
          <Code text={COMMAND} />
        </>
      ) : null}
      {step.step === "s3" && step.blocked === null ? (
        <GuideLink href={`${GUIDE}#files-on-s3`}>
          <Trans id="admin.grow.s3.guide">How to move files to S3</Trans>
        </GuideLink>
      ) : null}
    </>
  );
}

function Step({ step, grow, here }: { step: GrowStep; grow: Grow; here: Here }) {
  const heading = useId();
  const words = STEP_WORDS[step.step];
  const suggested = SUGGESTED[grow.tight] === step.step;
  return (
    <li
      data-testid={`grow-${step.step}`}
      data-suggested={suggested}
      className={`flex min-w-0 flex-col gap-2 border-t border-border pt-3 ${suggested ? "border-s-4 border-s-attention ps-3" : ""}`}
    >
      <h3 id={heading} className="font-medium">
        {words.name}
      </h3>
      {suggested ? (
        <p className="font-medium">
          <Trans id="admin.grow.suggested">This answers the tight spot.</Trans>
        </p>
      ) : null}
      <p>{words.gives}</p>
      <p className="text-text-muted">
        {step.stops ? (
          <Trans id="admin.grow.stops">Stops the service for a short while.</Trans>
        ) : (
          <Trans id="admin.grow.no_stop">Does not stop the service.</Trans>
        )}{" "}
        <Now step={step} />
      </p>
      <p>{words.needs}</p>
      {step.blocked === null || step.blocked === "needs_balancer" ? null : (
        <p>
          <Blocked step={step} connections={grow.connections} />
        </p>
      )}
      <PresentValue step={step} here={here} />
      <HowTo step={step} grow={grow} about={heading} />
    </li>
  );
}

/** What is tight now and every step that makes room. It runs nothing on the machine. */
export function GrowSection({ answer }: { answer: Monitoring }) {
  const { grow, now: asOf } = answer;
  const here = { servers: answer.copies.list, databases: answer.databases.list };
  return (
    <Section id="grow" title={<Trans id="admin.grow.title">Grow</Trans>} asOf={asOf}>
      <p className="font-medium">{TIGHT_WORDS[grow.tight]}</p>
      {grow.compose ? null : (
        <p>
          <Trans id="admin.grow.not_compose">
            This server is not run by the shipped compose file, so no line is given: each step says what it
            needs.
          </Trans>
        </p>
      )}
      <ul className="grid items-start gap-5 xl:grid-cols-2">
        {grow.steps.map((step) => (
          <Step key={step.step} step={step} grow={grow} here={here} />
        ))}
      </ul>
      <GuideLink href={GUIDE}>
        <Trans id="admin.grow.guide">The guide to growing, step by step</Trans>
      </GuideLink>
    </Section>
  );
}
