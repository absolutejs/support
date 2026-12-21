// What the support desk saw while the app ran, for the checks in
// `@absolutejs/support/health`: every desk operation (its database work) and
// every change handed to the app's `onChange` (its emails and live signals).
//
// The log is per process and lives on `globalThis` under a registered symbol,
// so every bundled entry point shares one log. Only operation names, change
// kinds and outcome kinds are kept: never a ticket, message or person.

export type SupportHealthSeries = "desk" | "notify";

export type SupportFailureKind =
  | "busy"
  | "conflict"
  | "down"
  | "error"
  | "full"
  | "permission"
  | "readonly"
  | "rejected"
  | "schema"
  | "timeout";

export type SupportHealthEvent = {
  at: number;
  key: string;
  kind: SupportFailureKind | "success";
  ok: boolean;
};

export type SupportHealthCounts = { failed: number; ok: number };

type SupportHealthLog = {
  counts: Map<string, Map<number, SupportHealthCounts>>;
  lastSuccess: Map<string, number>;
  series: Map<SupportHealthSeries, SupportHealthEvent[]>;
};

const MINUTE = 60_000;
const RETENTION_MS = 60 * MINUTE;
const MAX_EVENTS = 500;
const MAX_KEYS = 1_000;
const SUCCESS_SPACING_MS = 1_000;
const STATE = Symbol.for("@absolutejs/support/health-log");

const isLog = (value: unknown): value is SupportHealthLog =>
  value instanceof Object &&
  Reflect.get(value, "series") instanceof Map &&
  Reflect.get(value, "lastSuccess") instanceof Map;

const sharedLog = () => {
  const existing: unknown = Reflect.get(globalThis, STATE);
  if (isLog(existing)) return existing;
  const fresh: SupportHealthLog = {
    counts: new Map(),
    lastSuccess: new Map(),
    series: new Map(),
  };
  Reflect.set(globalThis, STATE, fresh);
  return fresh;
};

const log = sharedLog();

const capped = <Key>(entries: {
  size: number;
  delete: (key: Key) => boolean;
  keys: () => Iterable<Key>;
}) => {
  for (const key of entries.keys()) {
    if (entries.size <= MAX_KEYS) return;
    entries.delete(key);
  }
};

const count = (
  name: string,
  added: Partial<SupportHealthCounts>,
  when: number,
) => {
  let minutes = log.counts.get(name);
  if (!minutes) {
    minutes = new Map();
    log.counts.set(name, minutes);
    capped(log.counts);
  }
  const minute = Math.floor(when / MINUTE) * MINUTE;
  let counts = minutes.get(minute);
  if (!counts) {
    counts = { failed: 0, ok: 0 };
    minutes.set(minute, counts);
    for (const at of minutes.keys())
      if (at < when - RETENTION_MS) minutes.delete(at);
  }
  counts.failed += added.failed ?? 0;
  counts.ok += added.ok ?? 0;
};

const append = (series: SupportHealthSeries, event: SupportHealthEvent) => {
  const events = log.series.get(series) ?? [];
  events.push(event);
  if (events.length >= MAX_EVENTS * 2) events.splice(0, MAX_EVENTS);
  log.series.set(series, events);
};

/** Success events are spaced a second apart, but the first one after a failure
 *  is always kept: "in a row" must mean nothing worked in between. */
export const recordSupportSuccess = (
  series: SupportHealthSeries,
  key: string,
  when = Date.now(),
) => {
  const name = `${series}:${key}`;
  count(name, { ok: 1 }, when);
  const last = log.lastSuccess.get(name);
  if (last !== undefined && when - last < SUCCESS_SPACING_MS) return;
  log.lastSuccess.set(name, when);
  capped(log.lastSuccess);
  append(series, { at: when, key, kind: "success", ok: true });
};

export const recordSupportProblem = (
  series: SupportHealthSeries,
  key: string,
  kind: SupportFailureKind,
  when = Date.now(),
) => {
  const name = `${series}:${key}`;
  count(name, { failed: 1 }, when);
  log.lastSuccess.delete(name);
  append(series, { at: when, key, kind, ok: false });
};

const read = (value: unknown, name: string): unknown =>
  value instanceof Object ? Reflect.get(value, name) : undefined;

const MAX_CAUSES = 5;
const causesOf = (error: unknown) => {
  const chain: unknown[] = [];
  for (
    let link = error;
    link instanceof Object &&
    chain.length < MAX_CAUSES &&
    !chain.includes(link);
    link = read(link, "cause")
  )
    chain.push(link);
  return chain;
};

const statusOf = (error: unknown) => {
  for (const name of ["status", "statusCode", "httpStatus"]) {
    const value = Number(read(error, name));
    if (Number.isInteger(value) && value >= 100 && value < 600) return value;
  }
  const nested = Number(read(read(error, "response"), "status"));
  return Number.isInteger(nested) ? nested : Number.NaN;
};

/* Postgres reports a five-character SQLSTATE: in `code` (node-postgres,
 * postgres.js) or `errno` (Bun's SQL). */
const sqlStateOf = (error: unknown) =>
  [read(error, "code"), read(error, "errno")].find(
    (value): value is string =>
      typeof value === "string" && /^[0-9A-Z]{5}$/u.test(value),
  );

const SQL_STATES: ReadonlyArray<[RegExp, SupportFailureKind]> = [
  [/^42P01$|^42703$|^42883$/u, "schema"],
  [/^42501$/u, "permission"],
  [/^25006$/u, "readonly"],
  [/^57014$/u, "timeout"],
  [/^53100$/u, "full"],
  [/^53/u, "busy"],
  [/^08|^57P0[123]$/u, "down"],
  [/^40001$|^40P01$/u, "conflict"],
];

const kindOf = (error: unknown): SupportFailureKind => {
  const state = sqlStateOf(error);
  const known = state && SQL_STATES.find(([pattern]) => pattern.test(state));
  if (known) return known[1];
  const text = [
    read(error, "name"),
    read(error, "code"),
    read(error, "message"),
  ]
    .filter((part) => typeof part === "string")
    .join(" ");
  const status = statusOf(error);
  if (
    /TimeoutError|ETIMEDOUT|timed? ?out/iu.test(text) ||
    status === 408 ||
    status === 504
  )
    return "timeout";
  if (
    (status >= 500 && status < 600) ||
    /ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|EPIPE|fetch failed|unable to connect|Connection terminated|connection closed/iu.test(
      text,
    )
  )
    return "down";
  if (status === 429) return "busy";
  if (status >= 400 && status < 500) return "rejected";
  return "error";
};

/** The first cause that says more than "it failed". */
export const supportFailureKind = (error: unknown): SupportFailureKind =>
  causesOf(error)
    .map(kindOf)
    .find((kind) => kind !== "error") ?? "error";

export const recordSupportFailure = (
  series: SupportHealthSeries,
  key: string,
  error: unknown,
) => recordSupportProblem(series, key, supportFailureKind(error));

/* An error the app's `onChange` threw: the change itself was stored, so the
 * desk operation it surfaced through didn't fail. */
const fromNotify = new WeakSet<object>();

/** Hand a change to the app's `onChange`, recording how it went. */
export const watchNotify = async (key: string, run: () => Promise<void>) => {
  try {
    await run();
    recordSupportSuccess("notify", key);
  } catch (error) {
    recordSupportFailure("notify", key, error);
    if (error instanceof Object) fromNotify.add(error);
    throw error;
  }
};

export const supportCounts = (
  series: SupportHealthSeries,
  key: string,
  since: number,
) => {
  const total: SupportHealthCounts = { failed: 0, ok: 0 };
  for (const [minute, counts] of log.counts.get(`${series}:${key}`) ?? []) {
    if (minute + MINUTE <= since) continue;
    total.failed += counts.failed;
    total.ok += counts.ok;
  }
  return total;
};

export const supportHealthEvents = (series: SupportHealthSeries) => {
  const oldest = Date.now() - RETENTION_MS;
  return (log.series.get(series) ?? []).filter((event) => event.at >= oldest);
};

/** Forget everything recorded, for tests. */
export const clearSupportHealthLog = () => {
  log.counts.clear();
  log.lastSuccess.clear();
  log.series.clear();
};

const WATCHED = Symbol.for("@absolutejs/support/watched");

const isThenable = (value: unknown): value is PromiseLike<unknown> =>
  value instanceof Object && typeof Reflect.get(value, "then") === "function";

/**
 * Record every call on the desk, its nested `attachments`, `diagnostics` and
 * `recipients` included, keyed by the operation. Wrapping twice records once.
 */
export const watchSupportDesk = <Desk extends object>(
  desk: Desk,
  prefix = "",
): Desk => {
  if (Reflect.get(desk, WATCHED) === true) return desk;
  const nested = new Map<PropertyKey, unknown>();
  return new Proxy(desk, {
    get: (object, property) => {
      if (property === WATCHED) return true;
      const value: unknown = Reflect.get(object, property, object);
      if (typeof property !== "string") return value;
      const key = `${prefix}${property}`;
      if (value instanceof Object && typeof value !== "function") {
        if (!nested.has(property))
          nested.set(property, watchSupportDesk(value, `${key}.`));
        return nested.get(property);
      }
      if (typeof value !== "function") return value;
      const settle = (error: unknown) => {
        if (error instanceof Object && fromNotify.has(error))
          recordSupportSuccess("desk", key);
        else recordSupportFailure("desk", key, error);
      };
      return (...args: unknown[]) => {
        let result: unknown;
        try {
          result = Reflect.apply(value, object, args);
        } catch (error) {
          settle(error);
          throw error;
        }
        if (!isThenable(result)) return result;
        return Promise.resolve(result).then(
          (resolved) => {
            recordSupportSuccess("desk", key);
            return resolved;
          },
          (error: unknown) => {
            settle(error);
            throw error;
          },
        );
      };
    },
  });
};
