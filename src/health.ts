/**
 * `@absolutejs/support/health` — the health checks of the support desk, for
 * `@absolutejs/health`. Each check is described, so a status page can import
 * it. All of them are for the team.
 *
 *   const checker = createHealthChecker({
 *     checks: createSupportHealthChecks({ database: { db } }),
 *   });
 *
 * Nothing to wire: `createSupportDesk` records every operation and every
 * change it hands to `onChange`. A failed email doesn't count against the
 * desk, since the change was stored. Given the database, a third check reads
 * what the desk holds: tickets left waiting on the agents, diagnostic bundles
 * kept past their expiry and categories whose new tickets reach no one. No
 * message holds a ticket, message or person.
 */
import type {
  CheckResult,
  HealthCheckDefinition,
  HealthDescription,
  HealthStatus,
} from "@absolutejs/health";
import { and, count, eq, gt, isNull, lt, or } from "drizzle-orm";
import type { AnyPgDatabase } from "./desk";
import {
  supportDiagnostics,
  supportRecipients,
  supportTickets,
} from "./drizzle";
import {
  supportCounts,
  supportHealthEvents,
  type SupportFailureKind,
  type SupportHealthEvent,
  type SupportHealthSeries,
} from "./healthLog";

export { clearSupportHealthLog, type SupportHealthEvent } from "./healthLog";

export type SupportHealthCheckName =
  "support_desk" | "support_notify" | "support_backlog";

export type SupportHealthOptions = {
  /** Suggested status page heading, for checks you make public. */
  group?: string;
  /** The window failures are counted over. Default 15 min. */
  windowMs?: number;
  /** Failures in a row, with no success between, that fail a check. Default 3. */
  failAfter?: number;
  /** After the checks are created, how long a failing check passes (with
   *  `observed.wouldBe`). Default 2 min. */
  graceMs?: number;
  /** Read the desk's tables too, for `support_backlog`. */
  database?: {
    db: AnyPgDatabase;
    /** How long a ticket may wait on the agents. Default 24 h. */
    answerWithinMs?: number;
    /** How long past its expiry a diagnostic bundle may stay. Default 24 h. */
    purgeGraceMs?: number;
  };
  /** Leave out checks for parts the app doesn't use. */
  exclude?: readonly SupportHealthCheckName[];
  /** Per check: change its title, impact, audience, group or summary. */
  describe?: Partial<
    Record<SupportHealthCheckName, Partial<HealthDescription>>
  >;
  /** Clock, for tests. */
  now?: () => number;
};

const SOURCE = "@absolutejs/support";
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DEFAULT_WINDOW_MS = 15 * MINUTE;
const DEFAULT_GRACE_MS = 2 * MINUTE;
const DEFAULT_FAIL_AFTER = 3;
const DEFAULT_ANSWER_MS = 24 * HOUR;
const DEFAULT_PURGE_GRACE_MS = 24 * HOUR;
/* Categories with a ticket this recent should reach someone. */
const RECENT_CATEGORIES_MS = 7 * 24 * HOUR;
/* Half of them failing is broken, even when others get through. */
const BROKEN_SHARE = 0.5;
const ATTEMPTS_TO_JUDGE = 5;

/* Missing tables or columns stop every operation until migrations run. */
const LASTING: readonly SupportHealthEvent["kind"][] = ["schema"];
const REASONS: Partial<Record<SupportFailureKind, string>> = {
  busy: ": the database has no connections to spare",
  conflict: ": writes keep colliding",
  down: ": it can't be reached",
  full: ": the database is out of disk",
  permission: ": the database refuses the app's role",
  readonly: ": the database only accepts reads",
  rejected: ": the request is refused",
  schema:
    ": the support tables are missing or out of date (have the migrations run?)",
  timeout: ": it doesn't answer in time",
};

const verdict = (
  status: HealthStatus,
  message: string,
  observed?: Record<string, unknown>,
): CheckResult => ({ message, status, ...(observed && { observed }) });

const failuresInRow = (events: readonly SupportHealthEvent[]) =>
  events.slice(events.findLastIndex((event) => event.ok) + 1);

const plural = (count: number, one: string, many: string) =>
  `${count} ${count === 1 ? one : many}`;
const times = (count: number) => plural(count, "time", "times");

const reason = (events: readonly SupportHealthEvent[]) => {
  const [first] = events;
  return first &&
    first.kind !== "success" &&
    events.every((event) => event.kind === first.kind)
    ? (REASONS[first.kind] ?? "")
    : "";
};

export const createSupportHealthChecks = (
  options: SupportHealthOptions = {},
) => {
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
    name: SupportHealthCheckName,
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
    series: SupportHealthSeries,
    words: { failed: string; working: string },
    settings: { quiet?: SupportFailureKind; share?: number } = {},
  ) => {
    const since = now() - windowMs;
    const tolerated = settings.share ?? 0;
    const events = supportHealthEvents(series).filter(
      (event) => event.at >= since,
    );
    const byPart = Map.groupBy(events, (event) => event.key);
    const parts = [...byPart].map(([key, own]) => {
      const counts = supportCounts(series, key, since);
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

  const hours = (ms: number) =>
    ms % HOUR === 0 ? `${ms / HOUR} h` : `${Math.round(ms / MINUTE)} min`;

  /* What the desk's tables say about the people using it. */
  const backlog = async (
    database: NonNullable<SupportHealthOptions["database"]>,
  ) => {
    const { db } = database;
    const at = now();
    const answerWithinMs = database.answerWithinMs ?? DEFAULT_ANSWER_MS;
    const purgeGraceMs = database.purgeGraceMs ?? DEFAULT_PURGE_GRACE_MS;
    const waitedSince = new Date(at - answerWithinMs);
    let waiting: number;
    let overdue: number;
    let uncovered: string[];
    try {
      const [waitingRows, overdueRows, recipients, categories] =
        await Promise.all([
          // Waiting on the agents: never answered, or handed back and
          // untouched since.
          db
            .select({ total: count() })
            .from(supportTickets)
            .where(
              and(
                eq(supportTickets.status, "open"),
                isNull(supportTickets.deleted_at),
                or(
                  and(
                    isNull(supportTickets.first_response_at),
                    lt(supportTickets.created_at, waitedSince),
                  ),
                  lt(supportTickets.updated_at, waitedSince),
                ),
              ),
            ),
          db
            .select({ total: count() })
            .from(supportDiagnostics)
            .where(
              lt(supportDiagnostics.expires_at, new Date(at - purgeGraceMs)),
            ),
          db.select({ scope: supportRecipients.scope }).from(supportRecipients),
          db
            .selectDistinct({ category: supportTickets.category })
            .from(supportTickets)
            .where(
              and(
                isNull(supportTickets.deleted_at),
                gt(
                  supportTickets.created_at,
                  new Date(at - RECENT_CATEGORIES_MS),
                ),
              ),
            ),
        ]);
      waiting = Number(waitingRows[0]?.total ?? 0);
      overdue = Number(overdueRows[0]?.total ?? 0);
      // An app that never adds recipients tells people its own way.
      const scopes = new Set(recipients.map((row) => row.scope));
      uncovered =
        scopes.size === 0 || scopes.has("all")
          ? []
          : categories
              .map((row) => row.category)
              .filter((category) => !scopes.has(category))
              .toSorted();
    } catch {
      return verdict("warn", "The support tables couldn't be read", {
        readable: false,
      });
    }
    const observed = {
      diagnosticsPastExpiry: overdue,
      unrecipientedCategories: uncovered,
      waitingOnAgents: waiting,
    };
    const findings = [
      waiting > 0 &&
        `${plural(waiting, "ticket has", "tickets have")} waited more than ${hours(answerWithinMs)} on the agents`,
      overdue > 0 &&
        `${plural(overdue, "diagnostic bundle is", "diagnostic bundles are")} still stored more than ${hours(purgeGraceMs)} past expiry (is diagnostics.purgeExpired running?)`,
      uncovered.length > 0 &&
        `new ${uncovered.join(", ")} tickets reach no recipient`,
    ].filter((part) => typeof part === "string");
    if (findings.length === 0)
      return verdict(
        "pass",
        "Tickets are answered and nothing is kept past expiry",
        observed,
      );
    const [first = "", ...rest] = findings;
    return verdict(
      "warn",
      [first.charAt(0).toUpperCase() + first.slice(1), ...rest].join("; "),
      observed,
    );
  };

  add(
    "support_desk",
    {
      impact: "partial_outage",
      summary:
        "The support desk's database work fails, so tickets can't be opened, answered or read. Missing support tables fail at once.",
      title: "Support desk",
    },
    () =>
      judge("desk", {
        failed: "A support desk operation failed",
        working: "The support desk works",
      }),
  );

  add(
    "support_notify",
    {
      summary:
        "The app's onChange fails for ticket changes, so requesters and agents aren't told about new tickets and replies. The changes themselves are stored.",
      title: "Ticket notifications",
    },
    () =>
      judge("notify", {
        failed: "Telling people about a ticket change failed",
        working: "Ticket changes reach people",
      }),
  );

  const database = options.database;
  if (database)
    add(
      "support_backlog",
      {
        summary:
          "Tickets wait on the agents longer than they should, diagnostic bundles are kept past their expiry, or new tickets of a category reach no recipient.",
        title: "Support backlog",
      },
      () => backlog(database),
    );

  return checks;
};
