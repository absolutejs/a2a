import { A2aBodyLimit } from "./execution";
import {
  admit,
  buffer,
  bound,
  snapshot,
  text as readText,
  a2aOwnerKey,
  type A2aScope,
  type A2aExecutionPolicy,
} from "./execution";
import {
  A2A_AGENT_CARD_PATH,
  A2A_PROTOCOL_VERSION,
  type A2aAgentCard,
  type A2aCancelTaskRequest,
  type A2aGetTaskRequest,
  type A2aListTasksRequest,
  type A2aListTasksResponse,
  type A2aPushNotificationConfig,
  type A2aSendMessageRequest,
  type A2aSendMessageResponse,
  type A2aTask,
  type A2aStreamResponse,
} from "./types";
import { recordA2aFailure, recordA2aSuccess } from "./healthLog";

export class A2aClientError extends Error {
  constructor(
    message: string,
    readonly code?: number,
    readonly data?: unknown,
    readonly status?: number,
  ) {
    super(message);
    this.name = "A2aClientError";
  }
}

/* A remote agent answering with a JSON-RPC error (task not found, invalid
 * parameters, approval required) is the agent working; only transport
 * failures and its internal errors count against it. */
const remoteFailed = (error: unknown) =>
  !(error instanceof A2aClientError) ||
  error.code === undefined ||
  error.code === -32603;

const recordRemote = async <Result>(
  key: string,
  run: () => Promise<Result>,
): Promise<Result> => {
  try {
    const result = await run();
    recordA2aSuccess("remote", key);
    return result;
  } catch (error) {
    if (remoteFailed(error)) recordA2aFailure("remote", key, error);
    else recordA2aSuccess("remote", key);
    if (error instanceof A2aBodyLimit)
      throw new A2aClientError("A2A response too large");
    throw error instanceof A2aClientError
      ? error
      : new A2aClientError("A2A request failed");
  }
};

async function* recordRemoteStream<Item>(
  key: string,
  source: AsyncIterable<Item>,
): AsyncGenerator<Item> {
  try {
    yield* source;
    recordA2aSuccess("remote", key);
  } catch (error) {
    if (remoteFailed(error)) recordA2aFailure("remote", key, error);
    else recordA2aSuccess("remote", key);
    if (error instanceof A2aBodyLimit)
      throw new A2aClientError("A2A response too large");
    throw error instanceof A2aClientError
      ? error
      : new A2aClientError("A2A request failed");
  }
}

export type A2aFetch = (
  input: RequestInfo | URL,
  init?: RequestInit,
) => Promise<Response>;

const object = (value: unknown, field: string): Record<string, unknown> => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new A2aClientError(`${field} must be an object`);
  }
  return value as Record<string, unknown>;
};

const secureUrl = (value: unknown, field: string) => {
  if (typeof value !== "string")
    throw new A2aClientError(`${field} must be a URL`);
  const url = new URL(value);
  const local =
    url.protocol === "http:" &&
    (url.hostname === "localhost" || url.hostname === "127.0.0.1");
  if ((url.protocol !== "https:" && !local) || url.username || url.password) {
    throw new A2aClientError(`${field} must use HTTPS without credentials`);
  }
  return url.toString();
};

export const parseA2aAgentCard = (value: unknown): A2aAgentCard => {
  const card = object(value, "Agent Card");
  if (
    typeof card.name !== "string" ||
    typeof card.description !== "string" ||
    typeof card.version !== "string" ||
    !Array.isArray(card.supportedInterfaces) ||
    !Array.isArray(card.skills) ||
    !Array.isArray(card.defaultInputModes) ||
    !Array.isArray(card.defaultOutputModes)
  ) {
    throw new A2aClientError("Agent Card is missing required fields");
  }
  for (const [index, candidate] of card.supportedInterfaces.entries()) {
    const agentInterface = object(candidate, `supportedInterfaces[${index}]`);
    if (
      typeof agentInterface.protocolBinding !== "string" ||
      typeof agentInterface.protocolVersion !== "string"
    ) {
      throw new A2aClientError("Agent Card has an invalid interface");
    }
    secureUrl(agentInterface.url, `supportedInterfaces[${index}].url`);
  }
  return value as A2aAgentCard;
};

export const discoverA2aAgent = (
  origin: string,
  options?: {
    fetch?: A2aFetch;
    headers?: HeadersInit;
    maxResponseBytes?: number;
    timeoutMs?: number;
  },
): Promise<A2aAgentCard> =>
  recordRemote("discover", () => discover(origin, options));

const discover = async (
  origin: string,
  options?: {
    fetch?: A2aFetch;
    headers?: HeadersInit;
    maxResponseBytes?: number;
    timeoutMs?: number;
  },
): Promise<A2aAgentCard> => {
  bound(options?.maxResponseBytes ?? 1048576);
  const discoveryUrl = new URL(
    A2A_AGENT_CARD_PATH,
    secureUrl(origin, "origin"),
  );
  const response = await (options?.fetch ?? fetch)(discoveryUrl, {
    headers: { accept: "application/json", ...options?.headers },
    redirect: "error",
    signal: AbortSignal.timeout(options?.timeoutMs ?? 10_000),
  });
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    throw new A2aClientError(
      "Agent Card discovery failed",
      undefined,
      undefined,
      response.status,
    );
  }
  const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
  if (!contentType.includes("application/json")) {
    void response.body?.cancel().catch(() => {});
    throw new A2aClientError("Agent Card response is not JSON");
  }
  const text = await readText(response, options?.maxResponseBytes ?? 1048576);
  if (
    new TextEncoder().encode(text).byteLength >
    (options?.maxResponseBytes ?? 1_048_576)
  ) {
    throw new A2aClientError("Agent Card response is too large");
  }
  try {
    return parseA2aAgentCard(JSON.parse(text));
  } catch (error) {
    if (error instanceof A2aClientError) throw error;
    throw new A2aClientError("Agent Card returned invalid JSON");
  }
};

export const createA2aClient = ({
  scope,
  allowedOrigins,
  execution,
  agentCard,
  fetch: request = fetch,
  headers,
  extensions = [],
  maxResponseBytes = 5_000_000,
  protocolVersion = A2A_PROTOCOL_VERSION,
  timeoutMs = 30_000,
}: {
  scope: A2aScope;
  allowedOrigins: readonly string[];
  execution: A2aExecutionPolicy;
  agentCard: A2aAgentCard;
  extensions?: string[];
  fetch?: A2aFetch;
  headers?: HeadersInit | (() => HeadersInit | Promise<HeadersInit>);
  maxResponseBytes?: number;
  protocolVersion?: string;
  timeoutMs?: number;
}) => {
  const parsedAgentCard = parseA2aAgentCard(agentCard);
  const selected = parsedAgentCard.supportedInterfaces.find(
    (entry) =>
      entry.protocolBinding === "JSONRPC" &&
      entry.protocolVersion === protocolVersion,
  );
  if (!selected) {
    throw new A2aClientError(
      `Agent does not advertise A2A ${protocolVersion} JSON-RPC`,
    );
  }
  const destination = secureUrl(selected.url, "endpoint");
  if (
    !Array.isArray(allowedOrigins) ||
    !allowedOrigins.includes(new URL(destination).origin) ||
    typeof execution?.classify !== "function"
  )
    throw new A2aClientError("A2A destination or policy missing");
  bound(maxResponseBytes);
  if (
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs < 1 ||
    timeoutMs > 2147483647
  )
    throw new A2aClientError("Invalid timeout");
  a2aOwnerKey(scope, "client");
  const { tenantId, callerId } = scope,
    tenant = selected.tenant;
  if (tenant !== undefined && tenant !== tenantId)
    throw new A2aClientError("Tenant mismatch");
  const prepare = async (method: string, input: unknown) => {
    const params = snapshot({
      ...((input ?? {}) as object),
      ...(tenant === undefined ? {} : { tenant }),
    });
    if ("tenant" in params && params.tenant !== tenantId)
      throw new A2aClientError("Tenant mismatch");
    const grant = /^(Send|Cancel|Create|Delete)/.test(method)
      ? await admit(
          execution,
          {
            method,
            tenantId,
            callerId,
            destination,
            params,
            direction: "outbound",
          },
          undefined,
        )
      : undefined;
    return { params, grant };
  };
  let counter = 0;
  const call = <Result>(method: string, params: unknown): Promise<Result> =>
    recordRemote(method, async () => {
      const plan = await prepare(method, params);
      const run = (key?: string) => callOnce<Result>(method, plan.params, key);
      return plan.grant ? plan.grant(run) : run();
    });
  const callOnce = async <Result>(
    method: string,
    params: unknown,
    key?: string,
  ): Promise<Result> => {
    const supplied = typeof headers === "function" ? await headers() : headers;
    const requestHeaders = new Headers(supplied);
    requestHeaders.set("a2a-version", protocolVersion);
    if (extensions.length > 0) {
      requestHeaders.set("a2a-extensions", extensions.join(","));
    }
    requestHeaders.set("content-type", "application/json");
    const id = "a2a_" + ++counter;
    if (key) requestHeaders.set("idempotency-key", key);
    const response = await request(destination, {
      body: JSON.stringify({
        id,
        jsonrpc: "2.0",
        method,
        params: {
          ...(typeof params === "object" && params !== null ? params : {}),
        },
      }),
      headers: requestHeaders,
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      throw new A2aClientError(
        "A2A HTTP request failed",
        undefined,
        undefined,
        response.status,
      );
    }
    const contentType =
      response.headers.get("content-type")?.toLowerCase() ?? "";
    if (!contentType.includes("application/json")) {
      void response.body?.cancel().catch(() => {});
      throw new A2aClientError(
        "A2A response is not JSON",
        undefined,
        undefined,
        response.status,
      );
    }
    const source = await readText(response, maxResponseBytes);
    if (new TextEncoder().encode(source).byteLength > maxResponseBytes) {
      throw new A2aClientError(
        "A2A response is too large",
        undefined,
        undefined,
        response.status,
      );
    }
    let body: {
      error?: { code: number; data?: unknown; message: string };
      result?: Result;
    };
    try {
      body = JSON.parse(source) as typeof body;
    } catch {
      throw new A2aClientError(
        "A2A response returned invalid JSON",
        undefined,
        undefined,
        response.status,
      );
    }
    correlate(body, id);
    if (body.error) {
      throw new A2aClientError(
        "Remote A2A operation failed",
        body.error.code,
        safeDetails(body.error),
        response.status,
      );
    }
    if (body.result === undefined)
      throw new A2aClientError("Invalid A2A response");
    return body.result;
  };

  const stream = <Result>(
    method: string,
    params: unknown,
  ): AsyncGenerator<Result> =>
    recordRemoteStream(
      method,
      (async function* () {
        const plan = await prepare(method, params);
        if (plan.grant)
          yield* await plan.grant((key) =>
            buffer(
              streamOnce<Result>(method, plan.params, key),
              maxResponseBytes,
            ),
          );
        else yield* streamOnce<Result>(method, plan.params);
      })(),
    );
  const streamOnce = async function* <Result>(
    method: string,
    params: unknown,
    key?: string,
  ): AsyncGenerator<Result> {
    const supplied = typeof headers === "function" ? await headers() : headers;
    const requestHeaders = new Headers(supplied);
    requestHeaders.set("a2a-version", protocolVersion);
    requestHeaders.set("accept", "text/event-stream");
    requestHeaders.set("content-type", "application/json");
    if (extensions.length > 0)
      requestHeaders.set("a2a-extensions", extensions.join(","));
    const id = "a2a_" + ++counter;
    if (key) requestHeaders.set("idempotency-key", key);
    const response = await request(destination, {
      body: JSON.stringify({
        id,
        jsonrpc: "2.0",
        method,
        params: {
          ...(typeof params === "object" && params !== null ? params : {}),
        },
      }),
      headers: requestHeaders,
      method: "POST",
      redirect: "error",
    });
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      throw new A2aClientError(
        "A2A streaming request failed",
        undefined,
        undefined,
        response.status,
      );
    }
    const contentType =
      response.headers.get("content-type")?.toLowerCase() ?? "";
    if (!contentType.includes("text/event-stream")) {
      void response.body?.cancel().catch(() => {});
      throw new A2aClientError(
        "A2A streaming response is not an event stream",
        undefined,
        undefined,
        response.status,
      );
    }
    const reader = response.body?.getReader();
    if (reader === undefined)
      throw new A2aClientError("A2A stream has no body");
    try {
      let events = 0;
      const decoder = new TextDecoder("utf8", { fatal: true });
      let buffer = "";
      let bytes = 0;
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        bytes += chunk.value.byteLength;
        if (bytes > maxResponseBytes) {
          void reader.cancel().catch(() => {});
          throw new A2aClientError("A2A stream is too large");
        }
        buffer += decoder.decode(chunk.value, { stream: true });
        const frames = buffer.split(/\r?\n\r?\n/u);
        buffer = frames.pop() ?? "";
        for (const frame of frames) {
          const line = frame
            .split(/\r?\n/u)
            .filter((entry) => entry.startsWith("data:"))
            .map((entry) => entry.slice(5))
            .join("\n");
          if (!line) continue;
          let envelope: {
            error?: { code: number; data?: unknown; message: string };
            result?: Result;
          };
          try {
            envelope = JSON.parse(line.trim()) as typeof envelope;
          } catch {
            throw new A2aClientError("A2A stream returned invalid JSON");
          }
          correlate(envelope, id);
          if (++events > 4096) throw new A2aClientError("A2A record limit");
          if (envelope.error !== undefined) {
            throw new A2aClientError(
              "Remote A2A operation failed",
              envelope.error.code,
              safeDetails(envelope.error),
            );
          }
          if (envelope.result !== undefined) yield envelope.result;
        }
      }
      if (
        (buffer + decoder.decode()).trim() ||
        !events ||
        (key && response.headers.get("a2a-committed-events") !== String(events))
      )
        throw new A2aClientError("Incomplete A2A stream");
    } finally {
      void reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  };

  return {
    agentCard: parsedAgentCard,
    cancelTask: async (params: A2aCancelTaskRequest) =>
      await call<A2aTask>("CancelTask", params),
    getTask: async (params: A2aGetTaskRequest) =>
      await call<A2aTask>("GetTask", params),
    createPushNotificationConfig: (config: A2aPushNotificationConfig) =>
      call<A2aPushNotificationConfig>(
        "CreateTaskPushNotificationConfig",
        config,
      ),
    deletePushNotificationConfig: (taskId: string, id: string) =>
      call<Record<string, never>>("DeleteTaskPushNotificationConfig", {
        id,
        taskId,
      }),
    getExtendedAgentCard: async () =>
      parseA2aAgentCard(await call<A2aAgentCard>("GetExtendedAgentCard", {})),
    getPushNotificationConfig: (taskId: string, id: string) =>
      call<A2aPushNotificationConfig>("GetTaskPushNotificationConfig", {
        id,
        taskId,
      }),
    listPushNotificationConfigs: (taskId: string) =>
      call<{ configs: A2aPushNotificationConfig[]; nextPageToken?: string }>(
        "ListTaskPushNotificationConfigs",
        { taskId },
      ),
    listTasks: (params: A2aListTasksRequest = {}) =>
      call<A2aListTasksResponse>("ListTasks", params),
    sendMessage: (params: A2aSendMessageRequest) =>
      call<A2aSendMessageResponse>("SendMessage", params),
    sendStreamingMessage: (params: A2aSendMessageRequest) =>
      stream<A2aStreamResponse>("SendStreamingMessage", params),
    subscribeToTask: (id: string) =>
      stream<A2aStreamResponse>("SubscribeToTask", { id }),
  };
};

function correlate(value: unknown, id: string) {
  const r = value as Record<string, unknown>;
  if (
    !r ||
    r.id !== id ||
    r.jsonrpc !== "2.0" ||
    "error" in r === "result" in r ||
    ("error" in r &&
      !Number.isSafeInteger((r.error as { code?: unknown })?.code))
  )
    throw new A2aClientError("Invalid A2A correlation");
}
function safeDetails(e: { code: number; data?: unknown }) {
  if (e.code !== -32010 || !Array.isArray(e.data)) return;
  const id = e.data[0]?.actionId;
  if (typeof id === "string" && /^act_[A-Za-z0-9_-]{1,128}$/.test(id))
    return [{ actionId: id }];
}
