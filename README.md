# @absolutejs/a2a

An A2A Protocol **1.0** JSON-RPC client and server for AbsoluteJS. It implements
Agent Card discovery, messages, streaming, task subscriptions, filtered and
paginated task listing, push notification configuration, authenticated extended
cards, explicit version and extension negotiation, and AbsoluteJS Agency
enforcement.

Agency is a required host peer (`>=0.7.1 <0.8.0`), not a bundled dependency.
The host therefore owns one action ledger and one contract version across A2A
and every other agent transport. This package tests against exactly `0.7.1`;
support for a new Agency minor requires an explicit compatibility release.

Protocol reference: <https://a2a-protocol.org/latest/specification/>

The protocol version is intentionally pinned. A2A 1.0 changed its JSON-RPC
method names and Agent Card shape from 0.3; this package does not silently
downgrade and lose security or behavior.

## Security boundaries

Discovery and RPC clients require HTTPS outside localhost, reject credentials
in URLs and redirects, enforce timeouts and response-size limits, and validate
response media types. Servers authenticate before parsing bodies, cap request
sizes, bind every task and push configuration to the authenticated caller, and
refuse to advertise optional capabilities that are not configured.

```ts
import { createA2aHandler, createPostgresA2aTaskStore } from "@absolutejs/a2a";

const a2a = createA2aHandler({
  execution: hostExecutionPolicy,
  path: "/a2a",
  agentCard: {
    name: "Support Agent",
    description: "Resolves customer support cases.",
    version: "1.0.0",
    supportedInterfaces: [
      {
        protocolBinding: "JSONRPC",
        protocolVersion: "1.0",
        url: "https://example.com/a2a",
      },
    ],
    capabilities: {},
    defaultInputModes: ["text/plain"],
    defaultOutputModes: ["text/plain"],
    skills: [],
  },
  authorize: verifyA2aBearer,
  taskStore: createPostgresA2aTaskStore({ client }),
  agency: { agency },
  sendMessage: async ({ message }) => ({
    task: await startSupportTask(message),
  }),
});
```

## Optional protocol capabilities

The same handler supports the A2A 1.0 optional methods when their advertised
capabilities are configured:

```ts
import { createMemoryA2aPushNotificationConfigStore } from "@absolutejs/a2a";

const a2a = createA2aHandler({
  execution: hostExecutionPolicy,
  // ...the required configuration above
  pushNotifications: {
    store: createMemoryA2aPushNotificationConfigStore(),
  },
  extendedAgentCard: authenticatedCard,
  sendStreamingMessage: async function* (request, context) {
    yield* runAgentStream(request, context);
  },
  subscribeToTask: async function* (task, context) {
    yield* subscribeToAgentTask(task, context);
  },
});
```

For production push configuration storage, implement
`A2aPushNotificationConfigStore` with the same authorization-key isolation as
the included memory store. Webhook delivery should independently resolve DNS,
block private and link-local destinations, avoid redirects, authenticate each
request, and retry idempotently.

## Agency approval flow

When policy requires approval, the server returns an A2A extension error with
the Agency `actionId`. After approval, resend the same request with that ID at
`metadata[ABSOLUTE_AGENCY_EXTENSION].actionId`; Agency re-evaluates policy,
issues a single-use lease, and records the execution receipt.

## Health checks

`@absolutejs/a2a/health` gives `@absolutejs/health` described checks, all for the team.

```ts
import { createHealthChecker } from "@absolutejs/health";
import { createA2aHealthChecks } from "@absolutejs/a2a/health";

const checker = createHealthChecker({ checks: createA2aHealthChecks() });
```

Nothing to wire. `createA2aHandler` records how it answered each request, each call to its task and push stores, and each call to your own handlers. `createA2aClient` and `discoverA2aAgent` record calls to remote agents. The server turns unexpected errors into JSON-RPC internal errors and logs nothing, so these checks are where those errors show. Messages name methods and outcome kinds only, never a task, message, caller, tenant or agent URL. Methods the server doesn't know are logged as `other`, so callers can't grow the log.

| Check          | Fails when                                                                                                                                |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `a2a_requests` | The endpoint answers with internal errors. Protocol errors (task not found, invalid parameters) and Agency approval requests don't count. |
| `a2a_agent`    | Your `sendMessage`, streaming, `cancelTask` or extended-card handlers keep throwing, including mid-stream.                                |
| `a2a_store`    | The task or push-configuration store fails. Missing tables fail at once.                                                                  |
| `a2a_remote`   | Remote agents can't be reached or answer with internal errors. Their ordinary protocol answers don't count.                               |

A check fails after 3 failures in a row, or when half of 5 or more fail. Refused credentials and missing tables fail at once. Options: `windowMs` (15 min), `failAfter` (3), `graceMs` (2 min), `exclude`, `describe` and `group`. `@absolutejs/health` is an optional peer.

## Task isolation

Task ownership is always keyed by the authorization result. A caller cannot
probe, list, cancel, or overwrite another caller's task, and PostgreSQL updates
protect terminal task states atomically.

## Operator posture

Hosts that operate multi-agent fleets can attach trusted labels in the
authorization result and use the separate operator view. Labels are never read
from A2A request data. Operator results omit task artifacts and history unless
explicitly requested, so a status console does not accidentally retrieve task
payloads.

```ts
const taskStore = createPostgresA2aTaskStore({ client });

const authorized = {
  actor,
  authorizationKey,
  tenantId: tenant.id,
  callerId: actor.agentId,
  caller,
  ok: true as const,
  taskLabels: { clientId: actor.agentId, tenantId: tenant.id },
};

const posture = await taskStore.listForOperator({
  labels: { tenantId: tenant.id },
  pageSize: 25,
});
```

## Migrating to 0.5

Use the pinned Bun 1.4.5+absolute.2 build for development. Drain legacy workers and review active tasks before enabling the new handler. Both client and handler require an execution policy. Every send, including streaming, needs a trusted classification. Only use read-only for verified free reads. Cancellation and push configuration changes always require a grant.

```ts
const execution = {
  classify: classifyFromHostRegistry,
  authorizeWrite: authorizeExactOperation,
};
const client = createA2aClient({
  agentCard,
  execution,
  scope: { tenantId, callerId },
  allowedOrigins: ["https://agent.example"],
});
```

The receiver must authenticate tenantId, callerId and authorizationKey independently. Ignore classifications from messages. Keep Agency configured when required. Both send paths use Agency, including checks on resumed approvals. The client snapshots its destination and requires an explicit origin before calling its headers callback.

Each side supplies its own authorizeWrite(operation, context) returning an approval and a durable Reliability ToolLedger. The client context is undefined. Use createPostgresToolLedger with primary transactions and a protected exact JSON result store after applying TOOL_LEDGER_SCHEMA_SQL. Bind tenant to tenantId and account to callerId. Choose a stable businessKey per direction, destination and business intent. Reuse it across message and transport retries of the identical request. Use distinct one-time authorizationId values and Unix millisecond expiresAt. Forward the handler context's idempotencyKey and signal to downstream work. Do not use model-supplied grants. Retain independent Billing controls.

Write streams are limited to 1,024 events and 4 MiB before commit. The server sends the committed count in `a2a-committed-events`. Keep that header through proxies. The protected client requires it for write streams. Read streams remain live. If the destination may have acted, fence workers and review pending ledger records. Confirm the exact result or document no effect with evidence and authorize again. Never automatically resubmit on a lost response.

### Stored tasks

Apply a2aPostgresSchemaSql and reconcile every existing task against an independent owner roster. Call migrateA2aTaskOwner with the reviewed scope, legacyKey, new authorizationKey, full task, labels, operator actor and evidence reference. The update compares the saved snapshot and records scope_reviews atomically. Reject conflicts. Migrate push stores separately with the same a2aOwnerKey. Custom stores must keep owner, context and labels immutable, reject terminal changes and retain stop requests. Task IDs remain globally unique. Restrict operator stores to trusted operators and require explicit tenant filters.

Only submitted tasks cancel immediately. Claim work by persisting working status before dispatch. For detached workers use watchA2aTask(store, id, context.authorizationKey), await ready, check signal before dispatch, forward signal while running and close the watcher in finally. Active cancellation records metadata.cancelRequestedAt. Record a terminal state only after verified completion, confirmed cancellation or audited reconciliation. A stop request preserves the original ledger entry.

## Migration to 0.6.0

Use Agency 0.9 with a tenant-bound instance, operation authorization, trusted live policy revision and protected results. Review legacy pending actions offline and reissue approvals. Reuse a stable business key and exact inputs. Never automatically resubmit uncertain work. Supply agency.businessKey(operation, params, context) for validated caller scope on both send paths and cancellation.

## Apps that may not create schemas

On a shared database an app usually owns one schema and may not make more. Pass
a prefix instead of a schema name, to the SQL and to every store:

```ts
const tables = { prefix: "a2a" };

a2aPostgresSchemaSql(tables);
// and `namespace: tables` when you create a store
```

The tables are then made in the connection's own schema, as `a2a_…`. A prefix
is at most 16 lowercase letters, digits and underscores.
