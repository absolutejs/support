import { PGlite } from "@electric-sql/pglite";
import { beforeEach, describe, expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/pglite";
import {
  clearSupportHealthLog,
  createSupportHealthChecks,
  type SupportHealthCheckName,
  type SupportHealthOptions,
} from "../src/health";
import { createSupportDesk } from "../src/index";
import { SCHEMA } from "./schema";

let client: PGlite;
let db: ReturnType<typeof drizzle>;

beforeEach(async () => {
  clearSupportHealthLog();
  client = new PGlite();
  await client.exec(SCHEMA);
  db = drizzle({ client });
});

const run = async (
  name: SupportHealthCheckName,
  options: SupportHealthOptions = {},
) => {
  const check = createSupportHealthChecks({ graceMs: 0, ...options }).find(
    (entry) => entry.name === name,
  );
  if (!check) throw new Error(`no check ${name}`);
  return check.check();
};

const report = (subject = "Deploy does nothing") => ({
  body: "I click Deploy and nothing happens.",
  requester: { email: "someone@example.com", id: "u1", name: "Someone" },
  subject,
});

describe("support health", () => {
  test("quiet is never broken; the backlog check comes with the database", async () => {
    expect(createSupportHealthChecks().map((check) => check.name)).toEqual([
      "support_desk",
      "support_notify",
    ]);
    const checks = createSupportHealthChecks({ database: { db }, graceMs: 0 });
    expect(checks.map((check) => check.name)).toEqual([
      "support_desk",
      "support_notify",
      "support_backlog",
    ]);
    for (const check of checks) {
      expect((await check.check()).status).toBe("pass");
      expect(check.describe?.source).toBe("@absolutejs/support");
    }
  });

  test("operations are recorded, nested ones by their path", async () => {
    const desk = createSupportDesk({ db });
    const ticket = await desk.open(report());
    await desk.diagnostics.purgeExpired();
    await desk.get(ticket.id);
    const result = await run("support_desk");
    expect(result.status).toBe("pass");
    expect(result.observed?.successes).toBeGreaterThanOrEqual(3);
  });

  test("missing tables fail at once and say to run the migrations", async () => {
    const desk = createSupportDesk({ db: drizzle({ client: new PGlite() }) });
    await expect(desk.open(report())).rejects.toThrow();
    const result = await run("support_desk");
    expect(result.status).toBe("fail");
    expect(result.message).toContain(
      "the support tables are missing or out of date (have the migrations run?)",
    );
  });

  test("a failing onChange fails notifications, not the desk: the ticket is stored", async () => {
    const desk = createSupportDesk({
      db,
      onChange: () => {
        throw Object.assign(new Error("connect ECONNREFUSED"), {
          code: "ECONNREFUSED",
        });
      },
    });
    for (const subject of ["one", "two", "three"])
      await expect(desk.open(report(subject))).rejects.toThrow("ECONNREFUSED");
    expect((await desk.list()).tickets).toHaveLength(3);
    const notify = await run("support_notify");
    expect(notify.status).toBe("fail");
    expect(notify.message).toBe(
      "Telling people about a ticket change failed 3 times in a row: it can't be reached",
    );
    expect(notify.observed?.failing).toEqual(["opened"]);
    expect((await run("support_desk")).status).toBe("pass");
  });

  test("the backlog: tickets left waiting, diagnostics past expiry, categories nobody hears about", async () => {
    const desk = createSupportDesk({ db });
    const waiting = await desk.open(report("waiting"));
    const answered = await desk.open(report("answered"));
    await desk.reply({
      author: { id: "agent@example.com", kind: "agent" },
      body: "Looking now",
      ticketId: answered.id,
    });
    const old = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
    await client.query(
      "UPDATE support_tickets SET created_at = $1, updated_at = $1",
      [old],
    );
    await desk.diagnostics.store({
      bundle: { console: [] },
      captureId: "c1",
      expiresAt: old,
      sizeBytes: 10,
      ticketId: waiting.id,
    });
    await desk.recipients.add({ email: "bugs@example.com", scope: "bug" });

    const result = await run("support_backlog", { database: { db } });
    expect(result.status).toBe("warn");
    expect(result.message).toBe(
      "1 ticket has waited more than 24 h on the agents; 1 diagnostic bundle is still stored more than 24 h past expiry (is diagnostics.purgeExpired running?); new problem tickets reach no recipient",
    );
    expect(result.observed).toMatchObject({
      diagnosticsPastExpiry: 1,
      unrecipientedCategories: ["problem"],
      waitingOnAgents: 1,
    });

    await desk.reply({
      author: { id: "agent@example.com", kind: "agent" },
      body: "On it",
      ticketId: waiting.id,
    });
    await desk.diagnostics.purgeExpired();
    await desk.recipients.add({ email: "team@example.com", scope: "all" });
    expect((await run("support_backlog", { database: { db } })).status).toBe(
      "pass",
    );
  });

  test("a desk that never adds recipients isn't told about them", async () => {
    const desk = createSupportDesk({ db });
    await desk.open(report());
    expect(
      (await run("support_backlog", { database: { db } })).observed
        ?.unrecipientedCategories,
    ).toEqual([]);
  });

  test("unreadable tables warn instead of passing", async () => {
    const result = await run("support_backlog", {
      database: { db: drizzle({ client: new PGlite() }) },
    });
    expect(result.status).toBe("warn");
    expect(result.message).toBe("The support tables couldn't be read");
  });
});
