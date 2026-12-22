import { A2aBodyLimit } from "./execution";
import { type A2aStreamResponse, type A2aTask } from "./types";
import {
  a2aOwnerKey,
  admit,
  buffer,
  snapshot,
  text,
  bound,
  watchA2aTask,
} from "./execution";
import type { ActionRequestInput } from "@absolutejs/agency";
import {
  A2A_AGENT_CARD_PATH,
  A2A_PROTOCOL_VERSION,
  ABSOLUTE_AGENCY_EXTENSION,
  type A2aAgentCard,
  type A2aCancelTaskRequest,
  type A2aGetTaskRequest,
  type A2aListTasksRequest,
  type A2aPushNotificationConfig,
  type A2aRequestContext,
  type A2aSendMessageRequest,
  type A2aServerConfig,
} from "./types";
import { validateA2aPushUrl } from "./push";
import {
  recordA2aFailure,
  recordA2aSuccess,
  watchA2aCalls,
  watchA2aStream,
} from "./healthLog";

const JSON_HEADERS = { "content-type": "application/json" };
const errorResponse = (
  id: unknown,
  code: number,
  message: string,
  data?: unknown,
) =>
  new Response(
    JSON.stringify({
      error: { code, ...(data === undefined ? {} : { data }), message },
      id: id ?? null,
      jsonrpc: "2.0",
    }),
    { headers: JSON_HEADERS },
  );
const resultResponse = (id: unknown, result: unknown) =>
  new Response(JSON.stringify({ id, jsonrpc: "2.0", result }), {
    headers: JSON_HEADERS,
  });
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const validMessage = (value: unknown) =>
  isRecord(value) &&
  typeof value.messageId === "string" &&
  (value.role === "ROLE_USER" || value.role === "ROLE_AGENT") &&
  Array.isArray(value.parts) &&
  value.parts.length > 0;

const TERMINAL_TASK_STATES = new Set([
  "TASK_STATE_COMPLETED",
  "TASK_STATE_CANCELED",
  "TASK_STATE_FAILED",
  "TASK_STATE_REJECTED",
]);

const sseResponse = (
  id: unknown,
  events: AsyncIterable<unknown>,
  method: string,
  committed?: number,
  stop?: AbortController,
) => {
  const encoder = new TextEncoder(),
    iterator = events[Symbol.asyncIterator]();
  let closed = false,
    count = 0,
    bytes = 0;
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const item = await iterator.next();
        if (closed) return;
        if (item.done) {
          closed = true;
          controller.close();
          return;
        }
        const chunk = encoder.encode(
          "data: " +
            JSON.stringify({ id, jsonrpc: "2.0", result: item.value }) +
            "\n\n",
        );
        bytes += chunk.byteLength;
        if (++count > 4096 || bytes > 4194304) throw Error("A2A stream limit");
        controller.enqueue(chunk);
      } catch (error) {
        if (closed) return;
        closed = true;
        stop?.abort();
        recordA2aFailure("requests", method, error);
        controller.enqueue(
          encoder.encode(
            "data: " +
              JSON.stringify({
                id,
                jsonrpc: "2.0",
                error: { code: -32603, message: "Internal error" },
              }) +
              "\n\n",
          ),
        );
        controller.close();
        await iterator.return?.();
      }
    },
    async cancel() {
      closed = true;
      stop?.abort();
      await iterator.return?.();
    },
  });
  return new Response(stream, {
    headers: {
      ...(committed ? { "a2a-committed-events": String(committed) } : {}),
      "cache-control": "no-cache",
      "content-type": "text/event-stream",
      "x-accel-buffering": "no",
    },
  });
};

class AgencyRequiredError extends Error {
  constructor(
    readonly actionId: string,
    readonly requestable: boolean,
    message: string,
  ) {
    super(message);
  }
}

const defaultAction = <Caller>(
  operation: "SendMessage" | "CancelTask",
  params: unknown,
  context: A2aRequestContext<Caller>,
): ActionRequestInput => ({
  action: `a2a.${operation}`,
  actor: context.actor,
  effects:
    operation === "SendMessage"
      ? ["send", "write", "external-network"]
      : ["write"],
  idempotencyKey:
    operation === "SendMessage" &&
    isRecord(params) &&
    isRecord(params.message) &&
    typeof params.message.messageId === "string"
      ? params.message.messageId
      : undefined,
  input: params,
  resource: {
    id:
      operation === "CancelTask" &&
      isRecord(params) &&
      typeof params.id === "string"
        ? params.id
        : "remote-agent",
    type: operation === "CancelTask" ? "a2a_task" : "a2a_agent",
  },
});

const resumeActionId = (params: unknown) => {
  if (!isRecord(params) || !isRecord(params.metadata)) return undefined;
  const extension = params.metadata[ABSOLUTE_AGENCY_EXTENSION];
  return isRecord(extension) && typeof extension.actionId === "string"
    ? extension.actionId
    : undefined;
};

const withAgency = async <Caller, Result>(
  operation: "SendMessage" | "CancelTask",
  params: unknown,
  context: A2aRequestContext<Caller>,
  config: A2aServerConfig<Caller>,
  run: () => Promise<Result>,
) => {
  const integration = config.agency;
  if (!integration) return run();
  const resumed = resumeActionId(params);
  const normalized = structuredClone(params);
  if (isRecord(normalized) && isRecord(normalized.metadata)) {
    delete normalized.metadata[ABSOLUTE_AGENCY_EXTENSION];
    if (!Object.keys(normalized.metadata).length) delete normalized.metadata;
  }
  const action =
    integration.actionFor?.(operation, structuredClone(normalized), context) ??
    defaultAction(operation, normalized, context);
  const key =
    action.idempotencyKey ??
    (isRecord(normalized) && isRecord(normalized.message)
      ? normalized.message.messageId
      : isRecord(normalized)
        ? normalized.id
        : undefined);
  const requested = await integration.agency.request({
    ...action,
    actor: context.actor,
    idempotencyKey: key
      ? JSON.stringify([context.authorizationKey, operation, key])
      : undefined,
    input: {
      owner: context.authorizationKey,
      operation,
      params: normalized,
      action: action.input,
      method: context.method,
    },
  });
  const actionId = requested.action.actionId;
  if (resumed !== undefined && resumed !== actionId)
    throw Error("Mismatched Agency action");
  if (requested.decision.kind !== "allow" && !resumed)
    throw new AgencyRequiredError(
      actionId,
      requested.decision.requestable,
      "Approval required",
    );
  const lease = await integration.agency.issueLease(actionId);
  return (
    await integration.agency.execute({
      executor: "a2a",
      leaseId: lease.leaseId,
      run,
    })
  ).result;
};

export const withAgencyExtension = (card: A2aAgentCard): A2aAgentCard => ({
  ...card,
  capabilities: {
    ...card.capabilities,
    extensions: [
      ...(card.capabilities.extensions ?? []).filter(
        (extension) => extension.uri !== ABSOLUTE_AGENCY_EXTENSION,
      ),
      {
        description:
          "Returns approval-bound action IDs and accepts them in request metadata after approval.",
        uri: ABSOLUTE_AGENCY_EXTENSION,
      },
    ],
  },
});

/* Methods the log is keyed by; anything else a caller sends is "other", so
 * callers can't grow the log with made-up names. */
const KNOWN_METHODS = new Set([
  "CancelTask",
  "CreateTaskPushNotificationConfig",
  "DeleteTaskPushNotificationConfig",
  "GetExtendedAgentCard",
  "GetTask",
  "GetTaskPushNotificationConfig",
  "ListTaskPushNotificationConfigs",
  "ListTasks",
  "SendMessage",
  "SendStreamingMessage",
  "SubscribeToTask",
]);

const isAgencyRequired = (error: unknown) =>
  error instanceof AgencyRequiredError;

/* The app's own handlers, recorded for @absolutejs/a2a/health. Agency asking
 * for approval is the policy working, not the agent failing. */
const watchHandler =
  <Args extends unknown[], Result>(
    key: string,
    handler: (...args: Args) => Promise<Result> | Result,
  ) =>
  async (...args: Args): Promise<Result> => {
    try {
      const result = await handler(...args);
      recordA2aSuccess("agent", key);
      return result;
    } catch (error) {
      if (!isAgencyRequired(error)) recordA2aFailure("agent", key, error);
      throw error;
    }
  };

const watchConfig = <Caller>(
  config: A2aServerConfig<Caller>,
): A2aServerConfig<Caller> => {
  const { extendedAgentCard, sendStreamingMessage, subscribeToTask } = config;
  return {
    ...config,
    ...(config.cancelTask === undefined
      ? {}
      : { cancelTask: watchHandler("cancelTask", config.cancelTask) }),
    ...(typeof extendedAgentCard === "function"
      ? {
          extendedAgentCard: watchHandler(
            "extendedAgentCard",
            extendedAgentCard,
          ),
        }
      : {}),
    ...(config.pushNotifications === undefined
      ? {}
      : {
          pushNotifications: {
            ...config.pushNotifications,
            store: watchA2aCalls(
              "store",
              config.pushNotifications.store,
              "push.",
            ),
          },
        }),
    sendMessage: watchHandler("sendMessage", config.sendMessage),
    ...(sendStreamingMessage === undefined
      ? {}
      : {
          sendStreamingMessage: (params, context) =>
            watchA2aStream(
              "agent",
              "sendStreamingMessage",
              sendStreamingMessage(params, context),
            ),
        }),
    ...(subscribeToTask === undefined
      ? {}
      : {
          subscribeToTask: (task, context) =>
            watchA2aStream(
              "agent",
              "subscribeToTask",
              subscribeToTask(task, context),
            ),
        }),
    taskStore: watchA2aCalls("store", config.taskStore, "task."),
  };
};

export const createA2aHandler = <Caller>(
  unwatched: A2aServerConfig<Caller>,
) => {
  const config = watchConfig(unwatched);
  if (typeof config.execution?.classify !== "function")
    throw Error("A2A execution policy required");
  bound(config.maxRequestBytes ?? 1048576);
  const path = config.path ?? "/a2a";
  const card = config.agency
    ? withAgencyExtension(config.agentCard)
    : config.agentCard;
  const cardBody = JSON.stringify(card);
  const etag = `"${card.version}"`;
  const agentInterface = card.supportedInterfaces.find(
    (entry) =>
      entry.protocolBinding === "JSONRPC" &&
      entry.protocolVersion === A2A_PROTOCOL_VERSION,
  );
  if (!agentInterface) {
    throw new Error("Agent Card must advertise an A2A 1.0 JSONRPC interface");
  }
  if (
    card.capabilities.pushNotifications === true &&
    config.pushNotifications === undefined
  ) {
    throw new Error(
      "Agent Card advertises push notifications but no push store is configured",
    );
  }
  if (
    card.capabilities.extendedAgentCard === true &&
    config.extendedAgentCard === undefined
  ) {
    throw new Error(
      "Agent Card advertises an extended card but none is configured",
    );
  }

  return async (request: Request): Promise<Response | null> => {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === A2A_AGENT_CARD_PATH) {
      if (request.headers.get("if-none-match") === etag) {
        return new Response(null, { status: 304 });
      }
      return new Response(cardBody, {
        headers: {
          "cache-control": "public, max-age=300",
          "content-type": "application/json",
          etag,
        },
      });
    }
    if (url.pathname !== path) return null;
    if (request.method !== "POST") return new Response(null, { status: 405 });

    const auth = await config.authorize(request);
    if (!auth.ok) {
      return new Response("Unauthorized", {
        status: auth.status ?? 401,
      });
    }
    const contentType =
      request.headers.get("content-type")?.toLowerCase() ?? "";
    if (!contentType.includes("application/json")) {
      return errorResponse(null, -32005, "Content type not supported");
    }
    let body: unknown;
    try {
      const declared = Number(request.headers.get("content-length") ?? "0");
      const maxRequestBytes = config.maxRequestBytes ?? 1_048_576;
      if (declared > maxRequestBytes) {
        return errorResponse(null, -32600, "Request body too large");
      }
      const source = await text(request, maxRequestBytes);
      if (new TextEncoder().encode(source).byteLength > maxRequestBytes) {
        return errorResponse(null, -32600, "Request body too large");
      }
      body = JSON.parse(source);
    } catch (e) {
      if (e instanceof A2aBodyLimit)
        return errorResponse(null, -32600, "Request body too large");
      return errorResponse(null, -32700, "Invalid JSON payload");
    }
    if (!isRecord(body) || body.jsonrpc !== "2.0" || !("id" in body)) {
      return errorResponse(null, -32600, "Request payload validation error");
    }
    const id = body.id;
    if (request.headers.get("a2a-version") !== A2A_PROTOCOL_VERSION) {
      return errorResponse(id, -32009, "Protocol Version Not Supported", [
        {
          "@type": "a2a.protocol.VersionNotSupported",
          supportedVersions: [A2A_PROTOCOL_VERSION],
        },
      ]);
    }
    let owner: string;
    try {
      owner = a2aOwnerKey(auth, auth.authorizationKey);
    } catch {
      return errorResponse(id, -32600, "Invalid caller scope");
    }
    const stop = new AbortController(),
      signal = AbortSignal.any([stop.signal, request.signal]);
    const context: A2aRequestContext<Caller> = {
      tenantId: auth.tenantId,
      callerId: auth.callerId,
      method: String(body.method),
      signal,
      actor: auth.actor,
      authorizationKey: owner,
      caller: auth.caller,
      request,
      taskLabels: {
        ...auth.taskLabels,
        tenantId: auth.tenantId,
        callerId: auth.callerId,
      },
    };
    const requiredExtensions = (card.capabilities.extensions ?? [])
      .filter((extension) => extension.required === true)
      .map((extension) => extension.uri);
    const requestedExtensions = new Set(
      (request.headers.get("a2a-extensions") ?? "")
        .split(",")
        .map((value) => value.trim())
        .filter(Boolean),
    );
    const missingExtension = requiredExtensions.find(
      (extension) => !requestedExtensions.has(extension),
    );
    if (missingExtension !== undefined) {
      return errorResponse(id, -32008, "Required extension not supported", [
        {
          "@type": "a2a.protocol.ExtensionSupportRequired",
          uri: missingExtension,
        },
      ]);
    }
    const params = body.params;
    if (
      agentInterface.tenant !== undefined &&
      (!isRecord(params) || params.tenant !== agentInterface.tenant)
    ) {
      return errorResponse(id, -32602, "Invalid tenant routing parameter");
    }
    if (
      isRecord(params) &&
      params.tenant !== undefined &&
      params.tenant !== auth.tenantId
    )
      return errorResponse(id, -32602, "Tenant mismatch");
    const method =
      typeof body.method === "string" && KNOWN_METHODS.has(body.method)
        ? body.method
        : "other";
    try {
      const response = await (async (): Promise<Response> => {
        const grantFor = () =>
          admit(
            config.execution,
            {
              owner,
              tenantId: auth.tenantId,
              callerId: auth.callerId,
              destination: agentInterface.url,
              method,
              params,
              direction: "inbound",
            },
            context,
            request.signal,
          );
        async function mutate<T>(run: () => Promise<T>) {
          const grant = await grantFor();
          if (!grant) throw Error("A2A write grant missing");
          return grant(async (key) => {
            context.idempotencyKey = key;
            return run();
          });
        }
        if (method === "SendMessage" || method === "SendStreamingMessage") {
          const streaming = method === "SendStreamingMessage";
          if (streaming && card.capabilities.streaming !== true)
            return errorResponse(id, -32004, "Streaming is not supported");
          if (!isRecord(params) || !validMessage(params.message))
            return errorResponse(id, -32602, "Invalid parameters");
          const input = params as A2aSendMessageRequest;
          if (
            !input.message.messageId.trim() ||
            input.message.messageId.length > 512
          )
            return errorResponse(id, -32602, "Invalid message ID");
          const taskId = input.message.taskId;
          if (
            taskId !== undefined &&
            (!taskId ||
              typeof taskId !== "string" ||
              !(await config.taskStore.get(taskId, owner)))
          )
            return errorResponse(id, -32001, "Task not found");
          const persist = async (event: A2aStreamResponse) => {
            if ("task" in event) {
              const t = event.task;
              if (
                !t?.id ||
                !t.contextId ||
                !t.status?.state ||
                (taskId && t.id !== taskId)
              )
                throw Error("Invalid task");
              await config.taskStore.save(t, owner, context.taskLabels);
            }
          };
          const run = async function* (
            key?: string,
          ): AsyncGenerator<A2aStreamResponse> {
            const watcher = taskId
              ? watchA2aTask(config.taskStore, taskId, owner)
              : undefined;
            try {
              await watcher?.ready;
              context.signal = watcher
                ? AbortSignal.any([signal, watcher.signal])
                : signal;
              context.signal.throwIfAborted();
              context.idempotencyKey = key;
              if (streaming && config.sendStreamingMessage)
                yield* config.sendStreamingMessage(input, context);
              else
                yield (await config.sendMessage(
                  input,
                  context,
                )) as A2aStreamResponse;
            } finally {
              watcher?.close();
            }
          };
          let live: AsyncGenerator<A2aStreamResponse> | undefined;
          const result = await withAgency(
            "SendMessage",
            params,
            context,
            config,
            async () => {
              const grant = await grantFor();
              if (grant)
                return grant(async (key) => {
                  const events = await buffer(run(key));
                  for (const event of events)
                    if (
                      !isRecord(event) ||
                      ![
                        "task",
                        "message",
                        "statusUpdate",
                        "artifactUpdate",
                      ].some((k) => isRecord(Reflect.get(event, k)))
                    )
                      throw Error("Invalid write result");
                  return events;
                });
              if (!streaming) return buffer(run());
              live = run();
              const first = await live.next();
              if (first.done) throw Error("Empty stream");
              return [first.value];
            },
          );
          if (!streaming) {
            await persist(result[0]!);
            return resultResponse(id, result[0]);
          }
          if (!live) {
            const last = new Map<string, A2aTask>();
            for (const e of result)
              if ("task" in e) last.set(e.task.id, e.task);
            for (const task of last.values()) await persist({ task });
            return sseResponse(
              id,
              (async function* () {
                yield* result;
              })(),
              method,
              result.length,
            );
          }
          const rest: AsyncGenerator<A2aStreamResponse> = live;
          return sseResponse(
            id,
            (async function* () {
              try {
                for (const e of result) {
                  await persist(e);
                  yield e;
                }
                for await (const e of rest) {
                  await persist(e);
                  yield e;
                }
              } finally {
                await rest.return(undefined);
              }
            })(),
            method,
            undefined,
            stop,
          );
        }
        if (body.method === "GetTask") {
          if (!isRecord(params) || typeof params.id !== "string") {
            return errorResponse(id, -32602, "Invalid parameters");
          }
          const task = await config.taskStore.get(
            (params as A2aGetTaskRequest).id,
            context.authorizationKey,
          );
          const historyLength = (params as A2aGetTaskRequest).historyLength;
          const visibleTask =
            task && historyLength !== undefined && task.history
              ? {
                  ...task,
                  history:
                    historyLength === 0
                      ? []
                      : task.history.slice(-historyLength),
                }
              : task;
          return visibleTask
            ? resultResponse(id, visibleTask)
            : errorResponse(id, -32001, "Task not found");
        }
        if (body.method === "ListTasks") {
          if (params !== undefined && !isRecord(params)) {
            return errorResponse(id, -32602, "Invalid parameters");
          }
          try {
            return resultResponse(
              id,
              await config.taskStore.list(
                context.authorizationKey,
                (params ?? {}) as A2aListTasksRequest,
              ),
            );
          } catch {
            return errorResponse(
              id,
              -32602,
              "Invalid task filters or page token",
            );
          }
        }
        if (body.method === "CancelTask") {
          if (!isRecord(params) || typeof params.id !== "string") {
            return errorResponse(id, -32602, "Invalid parameters");
          }
          const taskId = params.id;
          const owned = await config.taskStore.get(taskId, owner);
          if (!owned) return errorResponse(id, -32001, "Task not found");
          const task = await withAgency(
            "CancelTask",
            params,
            context,
            config,
            () =>
              mutate(async () => {
                const stopped = await config.taskStore.cancel(
                  taskId,
                  owner,
                  new Date().toISOString(),
                );
                if (!stopped) return null;
                if (
                  config.cancelTask &&
                  stopped.status.state !== "TASK_STATE_CANCELED"
                ) {
                  const confirmed = await config.cancelTask(
                    params as A2aCancelTaskRequest,
                    context,
                  );
                  if (
                    confirmed.id !== taskId ||
                    confirmed.contextId !== owned.contextId
                  )
                    throw Error("Invalid cancellation result");
                  if (
                    [
                      "TASK_STATE_COMPLETED",
                      "TASK_STATE_CANCELED",
                      "TASK_STATE_REJECTED",
                      "TASK_STATE_FAILED",
                    ].includes(confirmed.status.state)
                  ) {
                    await config.taskStore.save(
                      confirmed,
                      owner,
                      context.taskLabels,
                    );
                    return confirmed;
                  }
                }
                return stopped;
              }),
          );
          return task
            ? resultResponse(id, task)
            : errorResponse(id, -32002, "Task not cancelable");
        }
        if (body.method === "SubscribeToTask") {
          if (card.capabilities.streaming !== true) {
            return errorResponse(id, -32004, "Streaming is not supported");
          }
          if (!isRecord(params) || typeof params.id !== "string") {
            return errorResponse(id, -32602, "Invalid parameters");
          }
          const task = await config.taskStore.get(
            params.id,
            context.authorizationKey,
          );
          if (task === undefined)
            return errorResponse(id, -32001, "Task not found");
          if (TERMINAL_TASK_STATES.has(task.status.state)) {
            return errorResponse(
              id,
              -32004,
              "Cannot subscribe to a terminal task",
            );
          }
          const updates = config.subscribeToTask
            ? config.subscribeToTask(task, context)
            : (async function* () {
                let current = task;
                let previous = JSON.stringify(current);
                yield { task: current } as const;
                while (!TERMINAL_TASK_STATES.has(current.status.state)) {
                  await new Promise((resolve) => setTimeout(resolve, 250));
                  if (signal.aborted) return;
                  const next = await config.taskStore.get(
                    current.id,
                    context.authorizationKey,
                  );
                  if (next === undefined) return;
                  const serialized = JSON.stringify(next);
                  if (serialized !== previous) {
                    yield { task: next } as const;
                    previous = serialized;
                  }
                  current = next;
                }
              })();
          const withInitial = config.subscribeToTask
            ? (async function* () {
                yield { task } as const;
                yield* updates;
              })()
            : updates;
          return sseResponse(id, withInitial, method, undefined, stop);
        }
        if (
          body.method === "CreateTaskPushNotificationConfig" ||
          body.method === "GetTaskPushNotificationConfig" ||
          body.method === "ListTaskPushNotificationConfigs" ||
          body.method === "DeleteTaskPushNotificationConfig"
        ) {
          if (
            card.capabilities.pushNotifications !== true ||
            config.pushNotifications === undefined
          ) {
            return errorResponse(
              id,
              -32003,
              "Push notifications are not supported",
            );
          }
          if (!isRecord(params) || typeof params.taskId !== "string") {
            return errorResponse(id, -32602, "Invalid parameters");
          }
          const ownedTask = await config.taskStore.get(
            params.taskId,
            context.authorizationKey,
          );
          if (ownedTask === undefined)
            return errorResponse(id, -32001, "Task not found");
          const store = config.pushNotifications.store;
          if (body.method === "CreateTaskPushNotificationConfig") {
            if (typeof params.url !== "string") {
              return errorResponse(id, -32602, "Push URL is required");
            }
            let pushUrl: string;
            try {
              pushUrl = validateA2aPushUrl(params.url);
            } catch {
              return errorResponse(id, -32602, "Invalid push URL");
            }
            const createParams = {
              ...(params as A2aPushNotificationConfig),
              taskId: params.taskId,
              url: pushUrl,
            };
            const created = await mutate(async () =>
              store.create(createParams, owner),
            );
            return resultResponse(id, created);
          }
          if (body.method === "ListTaskPushNotificationConfigs") {
            const configs = await store.list(
              params.taskId,
              context.authorizationKey,
            );
            const pageSize = Math.min(
              100,
              Math.max(
                1,
                typeof params.pageSize === "number" ? params.pageSize : 50,
              ),
            );
            let offset = 0;
            if (
              typeof params.pageToken === "string" &&
              params.pageToken !== ""
            ) {
              try {
                offset = Number.parseInt(atob(params.pageToken), 10);
              } catch {
                offset = -1;
              }
              if (!Number.isSafeInteger(offset) || offset < 0) {
                return errorResponse(id, -32602, "Invalid page token");
              }
            }
            const page = configs.slice(offset, offset + pageSize);
            return resultResponse(id, {
              configs: page,
              nextPageToken:
                offset + page.length < configs.length
                  ? btoa(String(offset + page.length))
                  : "",
            });
          }
          if (typeof params.id !== "string") {
            return errorResponse(id, -32602, "Configuration id is required");
          }
          if (body.method === "GetTaskPushNotificationConfig") {
            const found = await store.get(
              params.taskId,
              params.id,
              context.authorizationKey,
            );
            return found
              ? resultResponse(id, found)
              : errorResponse(id, -32001, "Push configuration not found");
          }
          const { taskId, id: configId } = params;
          const deleted = await mutate(async () =>
            store.delete(taskId, configId, owner),
          );
          return deleted
            ? resultResponse(id, {})
            : errorResponse(id, -32001, "Push configuration not found");
        }
        if (body.method === "GetExtendedAgentCard") {
          if (
            card.capabilities.extendedAgentCard !== true ||
            config.extendedAgentCard === undefined
          ) {
            return errorResponse(
              id,
              -32007,
              "Extended Agent Card is not configured",
            );
          }
          const extended =
            typeof config.extendedAgentCard === "function"
              ? await config.extendedAgentCard(context)
              : config.extendedAgentCard;
          return resultResponse(id, extended);
        }
        return errorResponse(id, -32601, "Method not found");
      })();
      // Every answer but an internal error is the server working.
      recordA2aSuccess("requests", method);
      return response;
    } catch (error) {
      if (error instanceof AgencyRequiredError) {
        recordA2aSuccess("requests", method);
        return errorResponse(id, -32010, "Agency authorization required", [
          {
            "@type": ABSOLUTE_AGENCY_EXTENSION,
            actionId: error.actionId,
            reason: error.message,
            requestable: error.requestable,
          },
        ]);
      }
      recordA2aFailure("requests", method, error);
      return errorResponse(id, -32603, "Internal error");
    }
  };
};
