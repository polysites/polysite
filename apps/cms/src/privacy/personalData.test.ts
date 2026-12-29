import type { Payload } from "payload";
import { describe, expect, it } from "vitest";

import { buildExport } from "./export";
import { eraseBlockers, erasePersonalRecord, findPersonalRecords, personalDataCollections } from "./personalData";
import { reapplyErasures } from "./reapply";
import { subjectHash } from "./subject";

type Row = Record<string, unknown> & { id: number };

// Just enough of Payload: `site`, `like` (which, like the real one, also matches longer addresses) and paging.
function fakePayload(rows: Record<string, Row[]>) {
  const declared = [
    { slug: "rsvps", labels: { plural: "RSVPs" }, custom: { polysite: { personalData: { emailField: "email", toExport: (d: Row) => ({ name: d.name }) } } } },
    {
      slug: "orders",
      custom: {
        polysite: {
          personalData: {
            emailField: "email",
            toExport: (d: Row) => ({ total: d.total }),
            eraseBlocked: (d: Row) => (d.open ? `Order ${d.id} is open.` : undefined),
            erase: async ({ doc }: { doc: Row }) => Object.assign(rows.orders.find((r) => r.id === doc.id)!, { email: null, name: null }),
          },
        },
      },
    },
    { slug: "pages", custom: { polysite: { noTranslate: true } } },
  ];
  return {
    config: { collections: declared },
    find: async ({ collection, where, page = 1 }: { collection: string; where?: { and?: Record<string, { equals?: unknown; like?: string }>[] }; page?: number }) => {
      const docs = (rows[collection] ?? []).filter((r) =>
        collection === "privacy-requests" ? true : (where?.and ?? []).every((c) => Object.entries(c).every(([k, v]) => (v.like ? String(r[k] ?? "").toLowerCase().includes(v.like.toLowerCase()) : r[k] === v.equals))),
      );
      return { docs: docs.slice(page - 1, page), hasNextPage: page < docs.length };
    },
    delete: async ({ collection, id }: { collection: string; id: number }) => {
      rows[collection] = rows[collection].filter((r) => r.id !== id);
    },
  } as unknown as Payload;
}

const data = () => ({
  rsvps: [
    { id: 1, site: 1, email: "Anna@Example.org", name: "Anna" },
    { id: 2, site: 1, email: "joanna@example.org", name: "Joanna" },
    { id: 3, site: 2, email: "anna@example.org", name: "Anna elsewhere" },
  ] as Row[],
  orders: [
    { id: 7, site: 1, email: "anna@example.org", name: "Anna", total: 2500 },
    { id: 8, site: 1, email: null, name: null, total: 100 },
  ] as Row[],
});

describe("a plugin's personal records", () => {
  it("come only from collections that declare them", () => {
    expect(personalDataCollections(fakePayload({}).config as never).map((c) => [c.slug, c.label])).toEqual([
      ["rsvps", "RSVPs"],
      ["orders", "orders"],
    ]);
  });

  it("are found on the request's own site, however the address was typed, and never for a longer address", async () => {
    const found = await findPersonalRecords(fakePayload(data()), 1, "anna@example.org");
    expect(found.map((r) => [r.slug, r.doc.id])).toEqual([
      ["rsvps", 1],
      ["orders", 7],
    ]);
    expect(buildExport("anna@example.org", [], found).otherRecords).toEqual([
      { type: "RSVPs", name: "Anna" },
      { type: "orders", total: 2500 },
    ]);
  });

  it("are deleted, or erased the way the plugin says", async () => {
    const rows = data();
    const payload = fakePayload(rows);
    for (const record of await findPersonalRecords(payload, 1, "anna@example.org")) await erasePersonalRecord(payload, record);
    expect(rows.rsvps.map((r) => r.id)).toEqual([2, 3]);
    expect(rows.orders[0]).toMatchObject({ id: 7, email: null, name: null, total: 2500 });
    expect(await findPersonalRecords(payload, 1, "anna@example.org")).toEqual([]);
  });

  it("say why they can't be erased yet", async () => {
    const rows = data();
    rows.orders[0].open = true;
    expect(eraseBlockers(await findPersonalRecords(fakePayload(rows), 1, "anna@example.org"))).toEqual(["Order 7 is open."]);
  });
});

describe("reapplyErasures", () => {
  const request = { id: 1, site: 1, subjectHash: subjectHash("s", "anna@example.org") };
  const submissions = () => [
    { id: 20, site: 1, submissionData: [{ field: "email", value: "anna@example.org" }] },
    { id: 21, site: 1, submissionData: [{ field: "email", value: "joanna@example.org" }] },
    { id: 22, site: 2, submissionData: [{ field: "email", value: "anna@example.org" }] },
  ];

  it("erases the person again on the site they asked, and nobody else", async () => {
    const rows: Record<string, Row[]> = { ...data(), "privacy-requests": [request], "form-submissions": submissions() };
    expect(await reapplyErasures(fakePayload(rows), "s")).toEqual({ fingerprints: 1, submissions: 1, records: 2, blocked: [] });
    expect(rows["form-submissions"].map((r) => r.id)).toEqual([21, 22]);
    expect(rows.rsvps.map((r) => r.id)).toEqual([2, 3]);
    expect(rows.orders[0].email).toBeNull();
  });

  it("reports what it had to leave, and erases the rest", async () => {
    const rows: Record<string, Row[]> = { ...data(), "privacy-requests": [request], "form-submissions": [] };
    rows.orders[0].open = true;
    expect(await reapplyErasures(fakePayload(rows), "s")).toMatchObject({ records: 1, blocked: ["Order 7 is open."] });
    expect(rows.orders[0].email).toBe("anna@example.org");
  });
});
