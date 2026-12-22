import type { A2aExecutionPolicy } from "../src";
export const scope = { tenantId: "test", callerId: "test-agent" };
export const policy: A2aExecutionPolicy<any> = {
  classify: () => "read-only",
  authorizeWrite: async () => ({
    approval: {
      tenant: scope.tenantId,
      account: scope.callerId,
      businessKey: "fixture",
      authorizationId: "test",
      expiresAt: Date.now() + 60000,
    },
    ledger: { durable: true, execute: (_, run) => run("key") },
  }),
};
export const clientPolicy = {
  scope,
  allowedOrigins: ["https://agent.test"],
  execution: policy,
};
