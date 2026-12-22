import { policy, clientPolicy, scope } from "./policy";
import { beforeEach, describe, expect, test } from "bun:test";
import {
  A2A_PROTOCOL_VERSION,
  createA2aClient,
  createA2aHandler,
  createMemoryA2aTaskStore,
  type A2aAgentCard,
  type A2aServerConfig,
  type A2aTaskStore,
} from "../src";
import {
  clearA2aHealthLog,
  createA2aHealthChecks,
  type A2aHealthCheckName,
} from "../src/health";

const card: A2aAgentCard = {
  capabilities: {},
  defaultInputModes: ["text/plain"],
  defaultOutputModes: ["text/plain"],
  description: "Test agent",
  name: "Test",
  skills: [],
  supportedInterfaces: [
    {
      protocolBinding: "JSONRPC",
      protocolVersion: A2A_PROTOCOL_VERSION,
      url: "https://agent.test/a2a",
    },
  ],
  version: "1.0.0",
};

beforeEach(() => clearA2aHealthLog());

const run = async (name: A2aHealthCheckName) => {
  const check = createA2aHealthChecks({ graceMs: 0 }).find(
    (entry) => entry.name === name,
  );
  if (!check) throw new Error(`no check ${name}`);
  return check.check();
};

const setup = (overrides: Partial<A2aServerConfig<{ id: string }>> = {}) => {
  const handler = createA2aHandler<{ id: string }>({
    execution: policy,
    agentCard: card,
    authorize: () => ({
      actor: { agentId: "caller-agent", scopes: ["a2a"], userId: "user-1" },
      ...scope,
      authorizationKey: "user-1",
      caller: { id: "user-1" },
      ok: true as const,
    }),
    sendMessage: async ({ message }) => ({
      task: {
        contextId: "context-1",
        id: `task-${message.messageId}`,
        status: { state: "TASK_STATE_WORKING" },
      },
    }),
    taskStore: createMemoryA2aTaskStore(),
    ...overrides,
  });
  const fetch = async (input: RequestInfo | URL, init?: RequestInit) =>
    (await handler(new Request(input, init))) ??
    new Response("not found", { status: 404 });
  return createA2aClient({ ...clientPolicy, agentCard: card, fetch });
};

const message = (id: string) => ({
  message: {
    messageId: id,
    parts: [{ text: "secret task text" }],
    role: "ROLE_USER" as const,
  },
});

describe("a2a health", () => {
  test("quiet is never broken", async () => {
    const checks = createA2aHealthChecks({ graceMs: 0 });
    expect(checks.map((check) => check.name)).toEqual([
      "a2a_requests",
      "a2a_agent",
      "a2a_store",
      "a2a_remote",
    ]);
    for (const check of checks) {
      expect((await check.check()).status).toBe("pass");
      expect(check.describe?.source).toBe("@absolutejs/a2a");
    }
  });

  test("a working exchange passes every check", async () => {
    const client = setup();
    await client.sendMessage(message("m1"));
    await client.getTask({ id: "task-m1" });
    for (const name of [
      "a2a_requests",
      "a2a_agent",
      "a2a_store",
      "a2a_remote",
    ] as const) {
      const result = await run(name);
      expect(result.status).toBe("pass");
      expect(result.observed?.successes).toBeGreaterThan(0);
    }
  });

  test("a handler that throws fails the agent and the endpoint, and the caller sees an internal error", async () => {
    const client = setup({
      sendMessage: async () => {
        throw new Error("model provider timed out");
      },
    });
    for (const id of ["m1", "m2", "m3"])
      await expect(client.sendMessage(message(id))).rejects.toMatchObject({
        code: -32603,
      });
    const agent = await run("a2a_agent");
    expect(agent.status).toBe("fail");
    expect(agent.message).toBe(
      "The agent's handlers failed 3 times in a row: it doesn't answer in time",
    );
    const requests = await run("a2a_requests");
    expect(requests.status).toBe("fail");
    expect(requests.observed?.failing).toEqual(["SendMessage"]);
    // Our endpoint failing is a remote internal error from the client's side.
    expect((await run("a2a_remote")).status).toBe("fail");
    expect(JSON.stringify([agent, requests])).not.toContain("secret task");
  });

  test("a store with missing tables fails at once", async () => {
    const memory = createMemoryA2aTaskStore();
    const taskStore: A2aTaskStore = {
      ...memory,
      get: async () => {
        throw Object.assign(new Error("relation does not exist"), {
          code: "42P01",
        });
      },
    };
    const client = setup({ taskStore });
    await expect(client.getTask({ id: "task-1" })).rejects.toThrow();
    const store = await run("a2a_store");
    expect(store.status).toBe("fail");
    expect(store.observed?.failing).toEqual(["task.get"]);
  });

  test("protocol errors are the server working", async () => {
    const client = setup();
    for (let attempt = 0; attempt < 3; attempt += 1)
      await expect(client.getTask({ id: "missing" })).rejects.toMatchObject({
        code: -32001,
      });
    expect((await run("a2a_requests")).observed?.failures).toBe(0);
    expect((await run("a2a_remote")).observed?.failures).toBe(0);
  });

  test("made-up methods are logged as other", async () => {
    setup();
    const handler = createA2aHandler<{ id: string }>({
      execution: policy,
      agentCard: card,
      authorize: () => ({
        actor: { agentId: "a", scopes: [], userId: "u" },
        ...scope,
        authorizationKey: "u",
        caller: { id: "u" },
        ok: true as const,
      }),
      sendMessage: async () => ({
        message: {
          messageId: "r",
          parts: [{ text: "ok" }],
          role: "ROLE_AGENT" as const,
        },
      }),
      taskStore: createMemoryA2aTaskStore(),
    });
    await handler(
      new Request("https://agent.test/a2a", {
        body: JSON.stringify({
          id: 1,
          jsonrpc: "2.0",
          method: "MadeUp-12345",
          params: {},
        }),
        headers: {
          "a2a-version": A2A_PROTOCOL_VERSION,
          "content-type": "application/json",
        },
        method: "POST",
      }),
    );
    const requests = await run("a2a_requests");
    expect(JSON.stringify(requests)).not.toContain("MadeUp");
  });

  test("a remote agent that can't be reached fails remote", async () => {
    const client = createA2aClient({
      ...clientPolicy,
      agentCard: card,
      fetch: async () => {
        throw new TypeError("fetch failed");
      },
    });
    for (let attempt = 0; attempt < 3; attempt += 1)
      await expect(client.getTask({ id: "task-1" })).rejects.toThrow();
    const remote = await run("a2a_remote");
    expect(remote.status).toBe("fail");
    expect(remote.message).toBe(
      "Calling remote agents failed 3 times in a row: it can't be reached",
    );
    expect(JSON.stringify(remote)).not.toContain("agent.test");
  });

  test("a stream that breaks mid-way is recorded", async () => {
    const client = setup({
      agentCard: { ...card, capabilities: { streaming: true } },
      sendStreamingMessage: async function* () {
        yield {
          task: {
            contextId: "c",
            id: "t",
            status: { state: "TASK_STATE_WORKING" as const },
          },
        };
        throw new Error("connect ECONNREFUSED");
      },
    });
    const events = [];
    try {
      for await (const event of client.sendStreamingMessage(message("s1")))
        events.push(event);
    } catch {
      // The stream ends with an internal error.
    }
    expect((await run("a2a_agent")).observed?.failing).toEqual([
      "sendStreamingMessage",
    ]);
    expect((await run("a2a_requests")).observed?.failing).toEqual([
      "SendStreamingMessage",
    ]);
  });
});
