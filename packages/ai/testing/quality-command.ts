// The quality set run with a real model, by hand. What reaches the outside world is handed in, so that the whole road
// can be run against a server of a test.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import {
  AI_PROVIDER_KINDS,
  AI_PURPOSES,
  AiError,
  type AiProvider,
  type AiProviderKind,
} from "@shoutory/core/ai";
import type { ModelProfile } from "@shoutory/core/ai/estimate";
import { z } from "zod";
import {
  averageOf,
  estimateRun,
  type Failure,
  LANGUAGES,
  QUALITY_CASES,
  type QualityVerdict,
  runQualitySet,
  SCORES,
} from "./quality-set.ts";

interface QualityTarget {
  readonly provider: AiProviderKind;
  /** A server of the operator's own; only `openai_compatible` has one. */
  readonly server: URL | undefined;
  /** The private ranges that server may sit in. */
  readonly allowCidrs: readonly string[];
}

export interface QualityWorld {
  readonly ci: string | undefined;
  readonly log: (line: string) => void;
  readonly readKey: (credentialsPath: string) => string;
  readonly clientFor: (target: QualityTarget, key: string) => AiProvider;
  /** The text of the migrations that fill the product's price list. */
  readonly priceSql: string;
  readonly reportDir: string;
  readonly now: () => Date;
}

const argumentsSchema = z
  .object({
    provider: z.enum(AI_PROVIDER_KINDS),
    model: z.string().min(1).max(200),
    "rubric-model": z.string().min(1).max(200).optional(),
    credentials: z.string().min(1).optional(),
    "written-yes": z.string().min(1).optional(),
    server: z.url({ protocol: /^https?$/ }).optional(),
    "allow-cidr": z.array(z.string()).optional(),
  })
  .refine((args) => (args.provider === "openai_compatible") === (args.server !== undefined), {
    path: ["server"],
    message: "a server goes with openai_compatible, and only with it",
  });

const option = { type: "string" } as const;

function argumentsOf(argv: readonly string[]) {
  const { values } = parseArgs({
    args: [...argv],
    options: {
      provider: option,
      model: option,
      "rubric-model": option,
      credentials: option,
      "written-yes": option,
      server: option,
      "allow-cidr": { type: "string", multiple: true },
    },
  });
  return argumentsSchema.parse(values);
}

const PRICE_ROW = /\('(\w+)',\s*(NULL|'[^']+'),\s*(\d+),\s*(\d+),\s*(\d+)\)/g;

/** The product's price list, read from the statements that fill it. */
export function priceList(sql: string, kind: AiProviderKind): readonly ModelProfile[] {
  return Array.from(sql.matchAll(PRICE_ROW))
    .filter((row) => row[1] === kind)
    .map(([, , model = "NULL", input, output, most]) => ({
      model: model === "NULL" ? null : model.slice(1, -1),
      inputWeight: Number(input),
      outputWeight: Number(output),
      maxOutputTokens: Number(most),
    }));
}

// As the product picks it: the model's own row, else its kind's.
function profileOf(rows: readonly ModelProfile[], model: string): ModelProfile {
  const found = rows.find((row) => row.model === model) ?? rows.find((row) => row.model === null);
  if (!found) throw new Error("the price list has no row for this provider");
  return found;
}

const MARKS = "~~~~~~";
const fenced = (text: string) => `${MARKS}\n${text}\n${MARKS}`;

const failureLine = ({ language, post, action, check, detail }: Failure) =>
  [language, post, action, check].filter(Boolean).join(" | ") + `: ${detail}`;

function scoreTable(verdict: QualityVerdict): string[] {
  const rows = LANGUAGES.flatMap((language) =>
    [...AI_PURPOSES, undefined].map((action) => {
      const own = verdict.rows.filter(
        (row) => row.one.language === language && (action === undefined || row.one.action === action),
      );
      const scores = SCORES.map((name) => averageOf(own, name)?.toFixed(2) ?? "-");
      return `| ${language} | ${action ?? "all"} | ${scores.join(" | ")} |`;
    }),
  );
  return [`| language | action | ${SCORES.join(" | ")} |`, "|---|---|---|---|---|", ...rows];
}

function reportOf(verdict: QualityVerdict, heading: readonly string[]): string {
  const failed = verdict.rows.filter((row) => row.failures.length > 0);
  const dropped = verdict.rows.flatMap((row) =>
    row.dropped.map((one) => `- ${row.one.post.id} | ${row.one.action}: ${one.detail}`),
  );
  return [
    "# Writing quality",
    ...heading,
    ...LANGUAGES.map((language) => `${language}: ${verdict.passed[language] ? "passed" : "FAILED"}`),
    "## Scores",
    scoreTable(verdict).join("\n"),
    "## Failures",
    ...verdict.failures.map((one) => `- ${failureLine(one)}`),
    "## Failed rows",
    ...failed.map((row) =>
      [
        `### ${row.one.post.id} | ${row.one.action} | ${row.one.language}`,
        ...row.failures.map((one) => `- ${one.check}: ${one.detail}`),
        "Source",
        fenced(row.one.post.text),
        "Answer",
        fenced(row.answer),
      ].join("\n\n"),
    ),
    "## Left out by a shortened or fitted post",
    dropped.join("\n") || "nothing",
    "",
  ].join("\n\n");
}

const NOTHING_SENT = 2;
const MILLION = 1_000_000;

type Arguments = ReturnType<typeof argumentsOf>;

/** Says what a run sends and can cost, before anything of it is sent. */
function announced(args: Arguments, rubricModel: string, world: QualityWorld) {
  const rows = priceList(world.priceSql, args.provider);
  const task = profileOf(rows, args.model);
  const judge = profileOf(rows, rubricModel);
  const estimates = estimateRun(task, judge);
  world.log(`${estimates.length} requests: ${QUALITY_CASES.length} tasks and as many judgments`);
  const unpriced = [...new Set([...(task.model ? [] : [args.model]), ...(judge.model ? [] : [rubricModel])])];
  const most = estimates.reduce((sum, one) => sum + one.reserve, 0) / MILLION;
  world.log(
    unpriced.length > 0
      ? `no price is listed for ${unpriced.join(" and ")}: what the run costs is not known`
      : `at most ${most.toFixed(2)} US dollars by the product's own estimate`,
  );
  return {
    maxOutputTokens: estimates[0]?.maxOutputTokens ?? 1,
    rubricMaxOutputTokens: estimates.at(-1)?.maxOutputTokens ?? 1,
  };
}

// The report is written, the verdict is said, and the exit code is the verdict's.
function reported(
  verdict: QualityVerdict,
  args: Arguments,
  rubricModel: string,
  key: string,
  world: QualityWorld,
): number {
  const at = world.now().toISOString();
  const heading = [
    `Provider: ${args.provider}`,
    `Model: ${args.model}`,
    `Judge: ${rubricModel}`,
    `Date: ${at}`,
  ];
  const path = join(world.reportDir, `ai-quality-${at.replaceAll(":", "-")}.md`);
  mkdirSync(world.reportDir, { recursive: true });
  // A server may send the key back in an answer.
  writeFileSync(path, reportOf(verdict, heading).replaceAll(key, "[the key]"));
  for (const language of LANGUAGES) {
    const count = verdict.failures.filter((one) => one.language === language).length;
    world.log(`${language}: ${verdict.passed[language] ? "passed" : `failed, ${count} failures`}`);
  }
  world.log(`report: ${path}`);
  return LANGUAGES.every((language) => verdict.passed[language]) ? 0 : 1;
}

/** 0 where both languages pass, 1 where one fails, 2 where nothing was judged. */
export async function runQualityCommand(argv: readonly string[], world: QualityWorld): Promise<number> {
  if (world.ci) {
    world.log("this run is made by hand with a real model: it does not run in CI");
    return NOTHING_SENT;
  }
  const args = argumentsOf(argv);
  const rubricModel = args["rubric-model"] ?? args.model;
  const bounds = announced(args, rubricModel, world);
  if (args["written-yes"] === undefined) {
    world.log("nothing was sent: add --written-yes <text> to run it");
    return NOTHING_SENT;
  }
  if (args.credentials === undefined) throw new Error("--credentials is required");
  const key = world.readKey(args.credentials);
  const server = args.server === undefined ? undefined : new URL(args.server);
  const target = { provider: args.provider, server, allowCidrs: args["allow-cidr"] ?? [] };
  let verdict: QualityVerdict;
  try {
    verdict = await runQualitySet({
      provider: world.clientFor(target, key),
      model: args.model,
      rubricModel,
      ...bounds,
    });
  } catch (error) {
    if (!(error instanceof AiError)) throw error;
    world.log(`stopped: ${error.errorClass}`);
    return NOTHING_SENT;
  }
  return reported(verdict, args, rubricModel, key, world);
}
