import { expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/bun-sql";
import {
  a2aPostgresSchemaSql,
  createDrizzleA2aTaskStore,
  createPostgresA2aTaskStore,
} from "../src";
import { queryClientOf, withTenantDatabase } from "./tenantDatabase";

const databaseUrl = process.env.DATABASE_URL;
const namespace = { prefix: "app_a2a" };

test("a prefix names tables and indexes, and creates no schema", () => {
  const schema = a2aPostgresSchemaSql(namespace);
  expect(schema).not.toContain("CREATE SCHEMA");
  expect(schema).toContain("TABLE IF NOT EXISTS app_a2a_tasks (");
  expect(schema).toContain("app_a2a_a2a_tasks_owner_idx ON app_a2a_tasks");
  expect(() => a2aPostgresSchemaSql({ prefix: "bad-name" })).toThrow();
});

test.skipIf(!databaseUrl)(
  "an app that may not create schemas keeps its tasks under a prefix",
  () =>
    withTenantDatabase(databaseUrl!, async (sql, own) => {
      await expect(
        (async () => sql.unsafe(a2aPostgresSchemaSql()))(),
      ).rejects.toThrow("permission denied");
      await sql.unsafe(a2aPostgresSchemaSql(namespace));
      await sql.unsafe(a2aPostgresSchemaSql(namespace));
      const stores = [
        createPostgresA2aTaskStore({
          client: queryClientOf(sql),
          namespace,
        }),
        createDrizzleA2aTaskStore(drizzle({ client: sql }), { namespace }),
      ];
      for (const [index, store] of stores.entries()) {
        const now = new Date().toISOString();
        const id = `task-${index}`;
        const labels = { tenantId: `tenant-${index}` };
        await store.save(
          {
            contextId: "context",
            id,
            status: { state: "TASK_STATE_SUBMITTED", timestamp: now },
          },
          "owner",
          labels,
        );
        expect(
          (await store.listForOperator({ labels, pageSize: 10 })).items,
        ).toHaveLength(1);
        expect(
          (await store.cancelForOperator(id, labels, now))?.task.status.state,
        ).toBe("TASK_STATE_CANCELED");
      }
      const places =
        await sql`select distinct schemaname from pg_tables where tablename like 'app_a2a_%'`;
      expect(
        places.map((row: { schemaname: string }) => row.schemaname),
      ).toEqual([own]);
    }),
);
