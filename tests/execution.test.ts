import { expect, test } from "bun:test";
import { SQL } from "bun";
import {
  createPostgresToolLedger,
  TOOL_LEDGER_SCHEMA_SQL,
} from "@absolutejs/reliability";
import {
  createA2aClient,
  createA2aHandler,
  createMemoryA2aTaskStore,
  createPostgresA2aTaskStore,
  a2aPostgresSchemaSql,
  a2aOwnerKey,
  migrateA2aTaskOwner,
  watchA2aTask,
  type A2aTask,
  type A2aSqlClient,
  type A2aExecutionPolicy,
} from "../src";
import { policy, clientPolicy, scope } from "./policy";
const card = {
  name: "Test",
  version: "1",
  description: "Test",
  skills: [],
  defaultInputModes: ["text/plain"],
  defaultOutputModes: ["text/plain"],
  capabilities: { streaming: true },
  supportedInterfaces: [
    {
      protocolBinding: "JSONRPC",
      protocolVersion: "1.0",
      url: "https://agent.test/a2a",
    },
  ],
};
const auth = {
  ...scope,
  authorizationKey: "owner",
  caller: {},
  actor: { userId: "u", agentId: "a", scopes: [] },
  ok: true as const,
};
const params = {
  message: {
    role: "ROLE_USER" as const,
    messageId: "one",
    parts: [{ text: "hello" }],
  },
};
const task: A2aTask = {
  contextId: "ctx",
  id: "one",
  status: { state: "TASK_STATE_WORKING" },
};
const local =
  (handler: ReturnType<typeof createA2aHandler>) =>
  async (input: RequestInfo | URL, init?: RequestInit) =>
    (await handler(new Request(input, init)))!;
test("both send paths honor Agency refusal before calling any handler", async () => {
  let checks = 0,
    calls = 0;
  const handler = createA2aHandler({
    execution: policy,
    agentCard: card,
    authorize: () => auth,
    agency: {
      businessKey: (op, p) => JSON.stringify([op, p]),
      agency: {
        request: async () => {
          checks++;
          return {
            action: { actionId: "act_1" },
            decision: { kind: "deny", requestable: false, reason: "private" },
          };
        },
      } as never,
    },
    sendMessage: () => {
      calls++;
      return { task };
    },
    taskStore: createMemoryA2aTaskStore(),
  });
  const client = createA2aClient({
    ...clientPolicy,
    agentCard: card,
    fetch: local(handler),
  });
  await expect(client.sendMessage(params)).rejects.toMatchObject({
    code: -32010,
  });
  await expect(client.sendStreamingMessage(params).next()).rejects.toThrow();
  expect([checks, calls]).toEqual([2, 0]);
});
test("a scoped task cannot move or lose its stop request", async () => {
  const store = createMemoryA2aTaskStore(),
    key = a2aOwnerKey(scope, "owner");
  await store.save(task, key, scope);
  expect(
    await store.get(
      task.id,
      a2aOwnerKey({ ...scope, tenantId: "other" }, "owner"),
    ),
  ).toBeUndefined();
  await expect(
    store.save(task, key, { ...scope, tenantId: "other" }),
  ).rejects.toThrow();
  const watch = watchA2aTask(store, task.id, key, 10);
  try {
    await watch.ready;
    expect(watch.signal.aborted).toBe(false);
    const stop = await store.cancel(task.id, key, new Date().toISOString());
    expect(stop?.metadata?.cancelRequestedAt).toBeString();
    for (let i = 0; i < 30 && !watch.signal.aborted; i++) await Bun.sleep(10);
    expect(watch.signal.aborted).toBe(true);
    await expect(store.save(task, key)).rejects.toThrow();
    await store.save(
      { ...task, status: { state: "TASK_STATE_COMPLETED" } },
      key,
    );
  } finally {
    watch.close();
  }
});
test("caller refuses a mismatched response, unapproved origin and missing grant", async () => {
  let calls = 0;
  const opts = {
    ...clientPolicy,
    agentCard: card,
    fetch: async () => {
      calls++;
      return Response.json({ jsonrpc: "2.0", id: "wrong", result: task });
    },
  };
  expect(() => createA2aClient({ ...opts, allowedOrigins: [] })).toThrow();
  const client = createA2aClient({
    ...opts,
    execution: { classify: () => "side-effect" },
  });
  await expect(client.sendMessage(params)).rejects.toThrow();
  expect(calls).toBe(0);
  await expect(client.getTask({ id: "one" })).rejects.toThrow("correlation");
});
test("oversized JSON and an abandoned stream cancel their readers", async () => {
  for (const streaming of [false, true]) {
    let cancelled = false,
      pulls = 0;
    const client = createA2aClient({
      ...clientPolicy,
      agentCard: card,
      maxResponseBytes: streaming ? 4096 : 32,
      fetch: async () =>
        new Response(
          new ReadableStream({
            pull(c) {
              if (++pulls > 8) return c.close();
              c.enqueue(
                new TextEncoder().encode(
                  streaming
                    ? 'data: {"jsonrpc":"2.0","id":"a2a_1","result":{"message":{}}}\\n\\n'.replaceAll(
                        "\\n",
                        "\n",
                      )
                    : " ".repeat(40),
                ),
              );
            },
            cancel() {
              cancelled = true;
            },
          }),
          {
            headers: {
              "content-type": streaming
                ? "text/event-stream"
                : "application/json",
            },
          },
        ),
    });
    if (streaming) {
      for await (const _ of client.sendStreamingMessage(params)) break;
    } else
      await expect(client.getTask({ id: "one" })).rejects.toThrow("too large");
    expect(cancelled).toBe(true);
    expect(pulls).toBeLessThan(8);
  }
});
const db = process.env.A2A_LEDGER_DATABASE;
test.skipIf(!db)(
  "PostgreSQL scopes, concurrent grants, replay after lost task save, and buffered streams",
  async () => {
    if (!db?.includes("@127.0.0.1:")) throw Error("Use disposable PostgreSQL");
    const pg = new SQL({ url: db, max: 4 });
    try {
      await pg.unsafe(TOOL_LEDGER_SCHEMA_SQL + a2aPostgresSchemaSql()).simple();
      const sql: A2aSqlClient = {
        query: async (q, v = []) => ({
          rows: await pg.unsafe(q.replaceAll("::jsonb", "::text::jsonb"), [
            ...v,
          ]),
        }),
      };
      const store = createPostgresA2aTaskStore({ client: sql });
      await store.save(task, "old", {});
      const review = {
        task,
        labels: {},
        scope,
        authorizationKey: "owner",
        legacyKey: "old",
        actor: "operator",
        evidence: "test",
      };
      await expect(
        migrateA2aTaskOwner(sql, { ...review, legacyKey: "wrong" }),
      ).rejects.toThrow();
      await migrateA2aTaskOwner(sql, review);
      const owner = a2aOwnerKey(scope, "owner");
      expect(await store.get(task.id, owner)).toEqual(task);
      await expect(
        store.save(task, owner, { tenantId: "other" }),
      ).rejects.toThrow();
      expect(
        (await store.cancel(task.id, owner, new Date().toISOString()))?.metadata
          ?.cancelRequestedAt,
      ).toBeString();
      await expect(store.save(task, owner)).rejects.toThrow();
      const saved = new Map<string, unknown>();
      const ledger = createPostgresToolLedger<unknown>({
        tenant: scope.tenantId,
        account: scope.callerId,
        results: {
          async save(k, v) {
            saved.set(k, v);
          },
          async load(k) {
            return saved.get(k);
          },
        },
        runner: {
          transaction: (fn) =>
            pg.begin((tx) =>
              fn({
                query: async (q, v = []) => ({
                  rows: await tx.unsafe(q, [...v]),
                }),
              }),
            ),
        },
      });
      const execution: A2aExecutionPolicy<any> = {
        classify: () => "side-effect",
        authorizeWrite: async (op) => ({
          approval: {
            tenant: scope.tenantId,
            account: scope.callerId,
            businessKey: op.direction + op.method,
            authorizationId: crypto.randomUUID(),
            expiresAt: Date.now() + 60000,
          },
          ledger,
        }),
      };
      let calls = 0,
        streams = 0,
        offline = true;
      const handler = createA2aHandler({
        execution,
        agentCard: card,
        authorize: () => auth,
        sendMessage: async (_, ctx) => {
          expect(ctx.idempotencyKey).toBeString();
          calls++;
          return { task: { ...task, id: "two" } };
        },
        async *sendStreamingMessage() {
          streams++;
          yield { task: { ...task, id: "three" } };
          yield {
            task: {
              ...task,
              id: "three",
              status: { state: "TASK_STATE_COMPLETED" },
            },
          };
        },
        taskStore: {
          ...store,
          save: async (...args) => {
            if (offline) throw Error("offline");
            return store.save(...args);
          },
        },
      });
      const fetch = local(handler);
      const inbound = createA2aClient({
        ...clientPolicy,
        agentCard: card,
        fetch,
      });
      await Promise.allSettled([
        inbound.sendMessage(params),
        inbound.sendMessage(params),
      ]);
      expect(calls).toBe(1);
      offline = false;
      expect((await inbound.sendMessage(params)).task?.id).toBe("two");
      expect(calls).toBe(1);
      const client = createA2aClient({
        ...clientPolicy,
        execution,
        agentCard: card,
        fetch,
      });
      const collect = async () => {
        const out = [];
        for await (const e of client.sendStreamingMessage(params)) out.push(e);
        return out;
      };
      const first = await collect();
      expect(first.length).toBe(2);
      expect(await collect()).toEqual(first);
      expect(streams).toBe(1);
      expect(saved.size).toBe(3);
    } finally {
      await pg.close();
    }
  },
);

test("remote messages and authentication details stay private and missing grants block writes", async () => {
  const client = createA2aClient({
    ...clientPolicy,
    agentCard: card,
    fetch: async () =>
      Response.json({
        jsonrpc: "2.0",
        id: "a2a_1",
        error: {
          code: -32603,
          message: "private fixture",
          data: { secret: "private" },
        },
      }),
  });
  await expect(client.getTask({ id: "one" })).rejects.toMatchObject({
    code: -32603,
    message: "Remote A2A operation failed",
    data: undefined,
  });
  let calls = 0;
  const handler = createA2aHandler({
    execution: { classify: () => "side-effect" },
    agentCard: card,
    authorize: () => auth,
    sendMessage: () => {
      calls++;
      return { task };
    },
    taskStore: createMemoryA2aTaskStore(),
  });
  const incoming = createA2aClient({
    ...clientPolicy,
    agentCard: card,
    fetch: local(handler),
  });
  await expect(incoming.sendMessage(params)).rejects.toThrow();
  await expect(incoming.sendStreamingMessage(params).next()).rejects.toThrow();
  expect(calls).toBe(0);
});
test("active cancellation signals a running scoped handler and preserves a verified late completion", async () => {
  const store = createMemoryA2aTaskStore();
  const key = a2aOwnerKey(scope, auth.authorizationKey);
  await store.save(task, key, scope);
  const entered = Promise.withResolvers<void>();
  const handler = createA2aHandler({
    execution: policy,
    agentCard: card,
    authorize: () => auth,
    taskStore: store,
    sendMessage: async (_, ctx) => {
      entered.resolve();
      await new Promise<void>((resolve) =>
        ctx.signal.addEventListener("abort", () => resolve(), { once: true }),
      );
      return { task: { ...task, status: { state: "TASK_STATE_COMPLETED" } } };
    },
  });
  const client = createA2aClient({
    ...clientPolicy,
    agentCard: card,
    fetch: local(handler),
  });
  const result = client.sendMessage({
    message: { ...params.message, taskId: task.id },
  });
  await entered.promise;
  expect((await client.cancelTask({ id: task.id })).status.state).toBe(
    "TASK_STATE_WORKING",
  );
  expect((await result).task?.status.state).toBe("TASK_STATE_COMPLETED");
});
