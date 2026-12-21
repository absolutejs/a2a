// What A2A saw while the app ran, for the checks in `@absolutejs/a2a/health`:
// how the server answered, calls to its task and push stores and to the app's
// own handlers, and calls to remote agents.
//
// The server turns any unexpected error into a JSON-RPC internal error and
// logs nothing, so without this log a broken handler or store goes unseen.
// The log is per process and lives on `globalThis` under a registered symbol,
// so every bundled entry point shares one log. Only method names and outcome
// kinds are kept: never a task, message, caller, tenant or agent URL.

export type A2aHealthSeries = "agent" | "remote" | "requests" | "store";

export type A2aFailureKind =
  | "busy"
  | "conflict"
  | "credentials"
  | "down"
  | "error"
  | "full"
  | "permission"
  | "readonly"
  | "rejected"
  | "schema"
  | "timeout";

export type A2aHealthEvent = {
  at: number;
  key: string;
  kind: A2aFailureKind | "success";
  ok: boolean;
};

export type A2aHealthCounts = { failed: number; ok: number };

type A2aHealthLog = {
  counts: Map<string, Map<number, A2aHealthCounts>>;
  lastSuccess: Map<string, number>;
  series: Map<A2aHealthSeries, A2aHealthEvent[]>;
};

const MINUTE = 60_000;
const RETENTION_MS = 60 * MINUTE;
const MAX_EVENTS = 500;
const MAX_KEYS = 1_000;
const SUCCESS_SPACING_MS = 1_000;
const STATE = Symbol.for("@absolutejs/a2a/health-log");

const isLog = (value: unknown): value is A2aHealthLog =>
  value instanceof Object &&
  Reflect.get(value, "series") instanceof Map &&
  Reflect.get(value, "lastSuccess") instanceof Map;

const sharedLog = () => {
  const existing: unknown = Reflect.get(globalThis, STATE);
  if (isLog(existing)) return existing;
  const fresh: A2aHealthLog = {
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

const count = (name: string, added: Partial<A2aHealthCounts>, when: number) => {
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

const append = (series: A2aHealthSeries, event: A2aHealthEvent) => {
  const events = log.series.get(series) ?? [];
  events.push(event);
  if (events.length >= MAX_EVENTS * 2) events.splice(0, MAX_EVENTS);
  log.series.set(series, events);
};

/** Success events are spaced a second apart, but the first one after a failure
 *  is always kept: "in a row" must mean nothing worked in between. */
export const recordA2aSuccess = (
  series: A2aHealthSeries,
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

export const recordA2aProblem = (
  series: A2aHealthSeries,
  key: string,
  kind: A2aFailureKind,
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

const SQL_STATES: ReadonlyArray<[RegExp, A2aFailureKind]> = [
  [/^42P01$|^42703$|^42883$/u, "schema"],
  [/^42501$/u, "permission"],
  [/^25006$/u, "readonly"],
  [/^57014$/u, "timeout"],
  [/^53100$/u, "full"],
  [/^53/u, "busy"],
  [/^08|^57P0[123]$/u, "down"],
  [/^40001$|^40P01$/u, "conflict"],
];

const kindOf = (error: unknown): A2aFailureKind => {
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
  if (
    status === 401 ||
    status === 403 ||
    /unauthori[sz]ed|forbidden|invalid api key/iu.test(text)
  )
    return "credentials";
  if (status === 429) return "busy";
  if (status >= 400 && status < 500) return "rejected";
  return "error";
};

/** The first cause that says more than "it failed". */
export const a2aFailureKind = (error: unknown): A2aFailureKind =>
  causesOf(error)
    .map(kindOf)
    .find((kind) => kind !== "error") ?? "error";

export const recordA2aFailure = (
  series: A2aHealthSeries,
  key: string,
  error: unknown,
) => recordA2aProblem(series, key, a2aFailureKind(error));

export const a2aCounts = (
  series: A2aHealthSeries,
  key: string,
  since: number,
) => {
  const total: A2aHealthCounts = { failed: 0, ok: 0 };
  for (const [minute, counts] of log.counts.get(`${series}:${key}`) ?? []) {
    if (minute + MINUTE <= since) continue;
    total.failed += counts.failed;
    total.ok += counts.ok;
  }
  return total;
};

export const a2aHealthEvents = (series: A2aHealthSeries) => {
  const oldest = Date.now() - RETENTION_MS;
  return (log.series.get(series) ?? []).filter((event) => event.at >= oldest);
};

/** Forget everything recorded, for tests. */
export const clearA2aHealthLog = () => {
  log.counts.clear();
  log.lastSuccess.clear();
  log.series.clear();
};

const isThenable = (value: unknown): value is PromiseLike<unknown> =>
  value instanceof Object && typeof Reflect.get(value, "then") === "function";

/**
 * Record every method call on a dependency in a series, keyed by the method.
 * Methods run on the object itself; wrapping twice records once.
 */
export const watchA2aCalls = <Target extends object>(
  series: A2aHealthSeries,
  target: Target,
  prefix = "",
): Target => {
  const marker = Symbol.for(`@absolutejs/a2a/watched/${series}/${prefix}`);
  if (Reflect.get(target, marker) === true) return target;
  /* The proxy stands on an empty object that inherits from the dependency,
   * not on the dependency itself: a frozen store's methods are
   * non-configurable, and a proxy must return those exactly as they are. */
  const stand: Target = Object.create(target);
  return new Proxy(stand, {
    get: (_stand, property) => {
      const object = target;
      if (property === marker) return true;
      const value: unknown = Reflect.get(object, property, object);
      if (typeof value !== "function" || typeof property !== "string")
        return value;
      return (...args: unknown[]) => {
        let result: unknown;
        try {
          result = Reflect.apply(value, object, args);
        } catch (error) {
          recordA2aFailure(series, `${prefix}${property}`, error);
          throw error;
        }
        if (!isThenable(result)) return result;
        return Promise.resolve(result).then(
          (resolved) => {
            recordA2aSuccess(series, `${prefix}${property}`);
            return resolved;
          },
          (error: unknown) => {
            recordA2aFailure(series, `${prefix}${property}`, error);
            throw error;
          },
        );
      };
    },
  });
};

/** Record each item an async iterable yields as fine, and an error
 *  mid-stream as a failure, under one key. */
export async function* watchA2aStream<Item>(
  series: A2aHealthSeries,
  key: string,
  source: AsyncIterable<Item>,
): AsyncGenerator<Item> {
  try {
    yield* source;
    recordA2aSuccess(series, key);
  } catch (error) {
    recordA2aFailure(series, key, error);
    throw error;
  }
}
