// Package-owned offline checks. Only static call metadata is inspected.
const targets = [
  {
    from: "@absolutejs/a2a",
    name: "createA2aClient",
    methods: ["getTask", "cancelTask"],
  },
];
function inspect(input, { absent, unknown }) {
  function a2a(r, c) {
    if (c.method) {
      r.text("id");
      if (c.method === "getTask") r.limit("historyLength", 0);
      const tenant = r.get("tenant"),
        scope = c.receiverLiteral?.("scope.tenantId");
      if (tenant === absent) return;
      r.text("tenant");
      if (scope === unknown) {
        r.pending.add("client tenant");
        return;
      }
      if (typeof tenant === "string" && tenant !== scope) {
        const pinned = selectedTenant(
          c.receiverMembers?.("agentCard.supportedInterfaces"),
          c.receiverLiteral("protocolVersion"),
        );
        if (pinned === unknown) r.pending.add("selected interface tenant");
        else if (pinned === scope)
          r.warnings.add(
            "The selected A2A interface overrides the task tenant",
          );
        else r.errors.add("Task tenant differs from client scope");
      }
      return;
    }
    timeout(r);
    for (const key of ["scope.tenantId", "scope.callerId"]) {
      const v = r.get(key);
      r.text(key);
      if (typeof v === "string" && (v.length > 512 || v.includes("\0")))
        r.errors.add("Invalid " + key);
    }
    const selected = selectedTenant(
      c.members?.("agentCard.supportedInterfaces", "list"),
      r.get("protocolVersion"),
    );
    const tenant = r.get("scope.tenantId");
    if (selected === unknown || tenant === unknown)
      r.pending.add("interface tenant");
    else if (selected !== absent && selected !== tenant)
      r.errors.add("Selected A2A interface tenant differs from client scope");
  }
  function selectedTenant(interfaces, version) {
    if (!interfaces || version === unknown) return unknown;
    for (const entry of interfaces) {
      const binding = entry.literal("protocolBinding"),
        v = entry.literal("protocolVersion");
      if (
        (binding !== unknown && binding !== "JSONRPC") ||
        (v !== unknown && v !== (version === absent ? "1.0" : version))
      )
        continue;
      if (binding === unknown || v === unknown) return unknown;
      return entry.literal("tenant");
    }
    return unknown;
  }
  function timeout(r) {
    if (r.get("timeoutMs") !== absent)
      range(r, "timeoutMs", r.get("timeoutMs"), 1, 2147483647, true);
  }
  function range(r, key, v, min, max, integer = false) {
    if (v === unknown) r.pending.add(key);
    else if (
      typeof v !== "number" ||
      !Number.isFinite(v) ||
      v < min ||
      v > max ||
      (integer && !Number.isSafeInteger(v))
    )
      r.errors.add("Invalid range for " + key);
  }
  a2a(input, input.call);
}
export default {
  contract: 1,
  check(context) {
    if (!context.reviewSource)
      return [
        {
          id: "source",
          label: "a2a diagnostics",
          status: "skip",
          detail: "Use Doctor 0.147.0 or later for package source checks.",
        },
      ];
    return context.reviewSource(targets, inspect);
  },
};
