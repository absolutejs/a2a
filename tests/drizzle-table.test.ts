import { expect, test } from "bun:test";
import type { PgTable } from "drizzle-orm/pg-core";
import { a2aDrizzleSchema } from "../src";

test("a2aDrizzleSchema tables are PgTable under the installed drizzle-orm", () => {
  const { tasks } = a2aDrizzleSchema();
  const table: PgTable = tasks;
  expect(table).toBe(tasks);
});
