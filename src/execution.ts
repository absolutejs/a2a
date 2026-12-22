export class A2aBodyLimit extends Error {}
import type { ToolApproval, ToolLedger } from "@absolutejs/reliability";
import type { A2aTask, A2aTaskStore } from "./types";
export type A2aScope = { tenantId: string; callerId: string };
export type A2aOperation = A2aScope & {
  method: string;
  destination: string;
  params: unknown;
  direction: "inbound" | "outbound";
  owner?: string;
};
export type A2aExecutionPolicy<C = undefined> = {
  classify: (
    operation: A2aOperation,
    context: C,
  ) => "read-only" | "side-effect" | Promise<"read-only" | "side-effect">;
  authorizeWrite?: (
    operation: A2aOperation,
    context: C,
  ) => Promise<{ approval: ToolApproval; ledger: ToolLedger<unknown> }>;
};
const valid = (v: string) =>
  typeof v === "string" &&
  v.trim().length > 0 &&
  v.length <= 512 &&
  !v.includes("\0");
export const a2aOwnerKey = (scope: A2aScope, key: string) => {
  if (!valid(scope.tenantId) || !valid(scope.callerId) || !valid(key))
    throw Error("Invalid A2A scope");
  return JSON.stringify(["a2a-v2", scope.tenantId, scope.callerId, key]);
};
export function bound(n: number) {
  if (!Number.isSafeInteger(n) || n < 1 || n > 67108864)
    throw Error("Invalid A2A byte limit");
  return n;
}
export async function text(body: Request | Response, max: number) {
  bound(max);
  const reader = body.body?.getReader();
  if (!reader) throw Error("Missing A2A body");
  let total = 0,
    source = "";
  const decoder = new TextDecoder("utf8", { fatal: true });
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return source + decoder.decode();
      total += value.byteLength;
      if (total > max) throw new A2aBodyLimit("A2A body too large");
      source += decoder.decode(value, { stream: true });
    }
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
export function snapshot<T>(value: T, limit = 4194304): T {
  const s = JSON.stringify(value, (_, x) => {
    if (
      (typeof x === "number" && !Number.isFinite(x)) ||
      typeof x === "function" ||
      typeof x === "symbol"
    )
      throw Error("Invalid JSON");
    return x;
  });
  if (!s || new TextEncoder().encode(s).byteLength > limit)
    throw Error("Invalid A2A payload size");
  return JSON.parse(s);
}
export async function buffer<T>(events: AsyncIterable<T>, max = 4194304) {
  const output: T[] = [];
  let left = Math.min(max, 4194304) - 2;
  for await (const event of events) {
    if (output.length >= 1024) throw Error("A2A event limit");
    const copy = snapshot(event, left);
    left -= new TextEncoder().encode(JSON.stringify(copy)).length + 1;
    output.push(copy);
  }
  if (!output.length) throw Error("Missing A2A result");
  return output;
}
export async function admit<C>(
  policy: A2aExecutionPolicy<C>,
  op: A2aOperation,
  ctx: C,
  signal?: AbortSignal,
) {
  const request = snapshot(op);
  const mode = op.method.startsWith("Send")
    ? await policy.classify(structuredClone(request), ctx)
    : "side-effect";
  signal?.throwIfAborted();
  if (mode === "read-only") return undefined;
  if (mode !== "side-effect" || !policy.authorizeWrite)
    throw Error("A2A write authorization required");
  const { approval, ledger } = await policy.authorizeWrite(
    structuredClone(request),
    ctx,
  );
  signal?.throwIfAborted();
  if (
    ledger?.durable !== true ||
    approval?.tenant !== op.tenantId ||
    approval.account !== op.callerId ||
    !Number.isSafeInteger(approval.expiresAt) ||
    approval.expiresAt <= Date.now()
  )
    throw Error("Invalid A2A authorization");
  return async <T>(run: (key: string) => Promise<T>) =>
    snapshot(
      await ledger.execute(
        {
          name: "a2a:" + op.direction + ":" + op.method,
          approval: structuredClone(approval),
          fingerprint: JSON.stringify(request),
          signal,
        },
        async (key) => {
          signal?.throwIfAborted();
          return snapshot(await run(key));
        },
      ),
    ) as T;
}
export const requestStop = (task: A2aTask, now: string): A2aTask =>
  task.status.state === "TASK_STATE_SUBMITTED"
    ? { ...task, status: { state: "TASK_STATE_CANCELED", timestamp: now } }
    : {
        ...task,
        metadata: {
          ...task.metadata,
          cancelRequestedAt: task.metadata?.cancelRequestedAt ?? now,
        },
      };
/** Run alongside a worker. A missing task or failed read also stops new work. */
export function watchA2aTask(
  store: A2aTaskStore,
  id: string,
  owner: string,
  intervalMs = 250,
) {
  if (
    !Number.isSafeInteger(intervalMs) ||
    intervalMs < 10 ||
    intervalMs > 60000
  )
    throw Error("Invalid polling interval");
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined,
    closed = false;
  const close = () => {
    closed = true;
    clearTimeout(timer);
  };
  const check = async () => {
    try {
      const task = await store.get(id, owner);
      if (
        !task ||
        task.metadata?.cancelRequestedAt ||
        [
          "TASK_STATE_COMPLETED",
          "TASK_STATE_FAILED",
          "TASK_STATE_REJECTED",
          "TASK_STATE_CANCELED",
        ].includes(task.status.state)
      )
        controller.abort();
    } catch {
      controller.abort();
    }
    if (!closed && !controller.signal.aborted)
      timer = setTimeout(check, intervalMs);
  };
  const ready = check();
  return { ready, signal: controller.signal, close };
}
