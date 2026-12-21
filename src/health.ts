/**
 * `@absolutejs/a2a/health` — the health checks of A2A, for
 * `@absolutejs/health`. Each check is described, so a status page can import
 * it. All of them are for the team.
 *
 *   const checker = createHealthChecker({
 *     checks: createA2aHealthChecks(),
 *   });
 *
 * Nothing to wire: `createA2aHandler` records how it answered each request,
 * each call to its task and push stores, and each call to the app's own
 * handlers; `createA2aClient` and `discoverA2aAgent` record calls to remote
 * agents. The server turns unexpected errors into JSON-RPC internal errors
 * and logs nothing, so these checks are where they show. Messages name
 * methods and outcome kinds only: never a task, message, caller, tenant or
 * agent URL.
 */
import type {
  CheckResult,
  HealthCheckDefinition,
  HealthDescription,
  HealthStatus,
} from "@absolutejs/health";
import {
  a2aCounts,
  a2aHealthEvents,
  type A2aFailureKind,
  type A2aHealthEvent,
  type A2aHealthSeries,
} from "./healthLog";

export { clearA2aHealthLog, type A2aHealthEvent } from "./healthLog";

export type A2aHealthCheckName =
  | "a2a_requests"
  | "a2a_agent"
  | "a2a_store"
  | "a2a_remote";

export type A2aHealthOptions = {
  /** Suggested status page heading, for checks you make public. */
  group?: string;
  /** The window failures are counted over. Default 15 min. */
  windowMs?: number;
  /** Failures in a row, with no success between, that fail a check. Default 3. */
  failAfter?: number;
  /** After the checks are created, how long a failing check passes (with
   *  `observed.wouldBe`). Default 2 min. */
  graceMs?: number;
  /** Leave out checks for parts the app doesn't use. */
  exclude?: readonly A2aHealthCheckName[];
  /** Per check: change its title, impact, audience, group or summary. */
  describe?: Partial<Record<A2aHealthCheckName, Partial<HealthDescription>>>;
  /** Clock, for tests. */
  now?: () => number;
};

const SOURCE = "@absolutejs/a2a";
const MINUTE = 60_000;
const DEFAULT_WINDOW_MS = 15 * MINUTE;
const DEFAULT_GRACE_MS = 2 * MINUTE;
const DEFAULT_FAIL_AFTER = 3;
/* Half of them failing is broken, even when others get through. */
const BROKEN_SHARE = 0.5;
const ATTEMPTS_TO_JUDGE = 5;

/* Refused credentials or missing tables stop everything until fixed. */
const LASTING: readonly A2aHealthEvent["kind"][] = ["credentials", "schema"];
const REASONS: Partial<Record<A2aFailureKind, string>> = {
  busy: ": it is rate limiting or out of capacity",
  conflict: ": writes keep colliding",
  credentials: ": it refuses the app's credentials",
  down: ": it can't be reached",
  full: ": it is out of space",
  permission: ": it refuses the app's role",
  readonly: ": it only accepts reads",
  rejected: ": it refuses the request",
  schema: ": its tables are missing or out of date",
  timeout: ": it doesn't answer in time",
};

const verdict = (
  status: HealthStatus,
  message: string,
  observed?: Record<string, unknown>,
): CheckResult => ({ message, status, ...(observed && { observed }) });

const failuresInRow = (events: readonly A2aHealthEvent[]) =>
  events.slice(events.findLastIndex((event) => event.ok) + 1);

const plural = (count: number, one: string, many: string) =>
  `${count} ${count === 1 ? one : many}`;
const times = (count: number) => plural(count, "time", "times");

const reason = (events: readonly A2aHealthEvent[]) => {
  const [first] = events;
  return first &&
    first.kind !== "success" &&
    events.every((event) => event.kind === first.kind)
    ? (REASONS[first.kind] ?? "")
    : "";
};

export const createA2aHealthChecks = (options: A2aHealthOptions = {}) => {
  const now = options.now ?? Date.now;
  const createdAt = now();
  const windowMs = options.windowMs ?? DEFAULT_WINDOW_MS;
  const failAfter = options.failAfter ?? DEFAULT_FAIL_AFTER;
  const graceMs = options.graceMs ?? DEFAULT_GRACE_MS;
  const excluded = new Set(options.exclude ?? []);
  const inWindow = `in the last ${Math.round(windowMs / MINUTE)} min`;

  const graced = (result: CheckResult): CheckResult =>
    result.status !== "pass" && now() - createdAt < graceMs
      ? verdict("pass", `Starting: ${result.message}`, {
          ...result.observed,
          wouldBe: result.status,
        })
      : result;

  const checks: HealthCheckDefinition[] = [];
  const add = (
    name: A2aHealthCheckName,
    description: Omit<HealthDescription, "impact"> &
      Partial<Pick<HealthDescription, "impact">>,
    check: () => CheckResult | Promise<CheckResult>,
  ) => {
    if (excluded.has(name)) return;
    const audience =
      options.describe?.[name]?.audience ?? description.audience ?? "team";
    checks.push({
      check: async () => graced(await check()),
      describe: {
        impact: "degraded",
        ...(options.group && audience === "public" && { group: options.group }),
        ...description,
        ...options.describe?.[name],
        audience,
        source: SOURCE,
      },
      kind: "readiness",
      name,
    });
  };

  /* Each part is judged by itself, so one that always fails can't hide behind
   * the others. */
  const judge = (
    series: A2aHealthSeries,
    words: { failed: string; working: string },
    settings: { quiet?: A2aFailureKind; share?: number } = {},
  ) => {
    const since = now() - windowMs;
    const tolerated = settings.share ?? 0;
    const events = a2aHealthEvents(series).filter((event) => event.at >= since);
    const byPart = Map.groupBy(events, (event) => event.key);
    const parts = [...byPart].map(([key, own]) => {
      const counts = a2aCounts(series, key, since);
      return {
        counts,
        failures: own.filter((event) => !event.ok),
        key,
        row: failuresInRow(own),
        share: counts.failed / Math.max(1, counts.failed + counts.ok),
      };
    });
    const worst = parts.toSorted((a, b) => b.row.length - a.row.length);
    const observed = {
      failing: parts
        .filter((part) => part.failures.length > 0)
        .map((part) => part.key),
      failures: parts.reduce((sum, part) => sum + part.counts.failed, 0),
      failuresInRow: worst[0]?.row.length ?? 0,
      successes: parts.reduce((sum, part) => sum + part.counts.ok, 0),
      windowMs,
    };
    const stays = worst.find(({ row }) => {
      const last = row.at(-1);
      return last !== undefined && LASTING.includes(last.kind);
    });
    if (stays)
      return verdict(
        "fail",
        `${words.failed}${reason(stays.row.slice(-1))}`,
        observed,
      );
    const [longest] = worst;
    if (longest && longest.row.length >= failAfter)
      return verdict(
        "fail",
        `${words.failed} ${times(longest.row.length)} in a row${reason(longest.row)}`,
        observed,
      );
    const message = (part: (typeof parts)[number]) =>
      `${words.failed} ${times(part.counts.failed)} ${inWindow}${reason(part.failures)}`;
    const broken = parts.find(
      ({ counts, share }) =>
        counts.failed + counts.ok >= ATTEMPTS_TO_JUDGE && share >= BROKEN_SHARE,
    );
    if (broken) return verdict("fail", message(broken), observed);
    // A quiet kind only counts in a row or as a broken share: anyone can
    // send one forged request.
    const some = parts.find(
      ({ failures, share }) =>
        failures.some((event) => event.kind !== settings.quiet) &&
        share >= tolerated,
    );
    if (some) return verdict("warn", message(some), observed);
    return verdict("pass", words.working, observed);
  };

  add(
    "a2a_requests",
    {
      impact: "partial_outage",
      summary:
        "The A2A endpoint answers requests with internal errors, so other agents can't message it or follow its tasks. Ordinary protocol errors and Agency approval requests don't count.",
      title: "A2A endpoint",
    },
    () =>
      judge("requests", {
        failed: "The A2A endpoint answered with internal errors",
        working: "The A2A endpoint answers",
      }),
  );

  add(
    "a2a_agent",
    {
      impact: "partial_outage",
      summary:
        "The app's own A2A handlers (sending messages, streaming, cancelling, the extended card) keep throwing.",
      title: "A2A agent",
    },
    () =>
      judge("agent", {
        failed: "The agent's handlers failed",
        working: "The agent's handlers answer",
      }),
  );

  add(
    "a2a_store",
    {
      impact: "partial_outage",
      summary:
        "The task or push-configuration store fails, so tasks can't be saved, found, listed or cancelled. Missing tables fail at once.",
      title: "A2A task store",
    },
    () =>
      judge("store", {
        failed: "The A2A store failed",
        working: "The A2A store answers",
      }),
  );

  add(
    "a2a_remote",
    {
      summary:
        "Remote agents this app calls can't be reached or answer with internal errors. Ordinary protocol answers, like a task that doesn't exist, don't count.",
      title: "Remote agents",
    },
    () =>
      judge("remote", {
        failed: "Calling remote agents failed",
        working: "Remote agents answer",
      }),
  );

  return checks;
};
