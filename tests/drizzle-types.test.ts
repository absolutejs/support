/**
 * The exported tables must be drizzle-orm tables of the version the package
 * is built against: a consumer hands them to `drizzle({ schema })`, to
 * relations and to drizzle-kit, all of which take a `PgTable`. Built against
 * an older drizzle, the declarations miss fields the current table config
 * requires and stop being assignable, so this file is checked by
 * `bun run typecheck` as much as it runs.
 */
import { describe, expect, test } from "bun:test";
import { getTableName } from "drizzle-orm";
import { PgTable } from "drizzle-orm/pg-core";
import {
  supportAttachments,
  supportDiagnostics,
  supportDrizzleSchema,
  supportEvents,
  supportMessages,
  supportRecipients,
  supportTickets,
} from "../src/index";

const tables: Record<string, PgTable> = {
  support_attachments: supportAttachments,
  support_diagnostics: supportDiagnostics,
  support_events: supportEvents,
  support_messages: supportMessages,
  support_recipients: supportRecipients,
  support_tickets: supportTickets,
};

const schema: Record<keyof typeof supportDrizzleSchema, PgTable> =
  supportDrizzleSchema;

describe("exported tables", () => {
  test("are drizzle PgTables under the names they are created with", () => {
    for (const [name, table] of Object.entries(tables)) {
      expect(table).toBeInstanceOf(PgTable);
      expect(getTableName(table)).toBe(name);
    }
  });

  test("supportDrizzleSchema holds every table", () => {
    expect(Object.values(schema).map(getTableName).sort()).toEqual(
      Object.keys(tables).sort(),
    );
  });
});
