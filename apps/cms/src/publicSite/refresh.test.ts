import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CollectionConfig, Config, Payload } from "payload";
import { publicSiteRefreshPlugin, sendChanges, shownOnSite, startPublicSiteRefresh } from "./refresh";

const meta = (polysite: object) => ({ custom: { polysite } });

describe("shownOnSite", () => {
  it("covers what visitors see and leaves out people's details, logs and private settings", () => {
    for (const slug of ["sites", "pages", "media", "redirects", "forms"]) expect(shownOnSite({ slug })).toBe(true);
    expect(shownOnSite({ slug: "post-categories", ...meta({ module: { value: "posts" } }) })).toBe(true);
    expect(shownOnSite({ slug: "news-settings", ...meta({ siteSettings: { key: "news", publicFields: ["path"] } }) })).toBe(true);
    expect(shownOnSite({ slug: "onboarding", ...meta({ siteSettings: { key: "onboarding", publicFields: [] } }) })).toBe(false);
    expect(shownOnSite({ slug: "event-rsvps", ...meta({ module: { value: "events" }, personalData: {} }) })).toBe(false);
    for (const slug of ["form-submissions", "email-logs", "users"]) expect(shownOnSite({ slug })).toBe(false);
  });
});

describe("telling the public site", () => {
  const sent: unknown[] = [];
  let ok = true;
  const order: string[] = [];
  const payload = {
    db: {
      commitTransaction: async () => void order.push("commit"),
      rollbackTransaction: async () => {},
    },
    findByID: async ({ id }: { id: number }) => ({ domain: `site${id}.test` }),
  } as unknown as Payload;
  const hooksOf = (slug: string) => {
    const built = publicSiteRefreshPlugin({ collections: [{ slug, fields: [] } as CollectionConfig] } as Config);
    return built.collections![0].hooks!;
  };
  const save = (slug: string, args: Record<string, unknown>, transactionID?: string) =>
    hooksOf(slug).afterChange![0]({ operation: "update", ...args, req: { payload, query: {}, transactionID, ...(args.req as object) } } as never);

  beforeEach(async () => {
    vi.stubEnv("NUXT_REVALIDATE_URL", "http://web.test/api/revalidate");
    vi.stubGlobal("fetch", async (_: string, init: { body: string }) => {
      order.push("send");
      if (ok) sent.push(JSON.parse(init.body));
      return { ok, status: ok ? 200 : 503 };
    });
    vi.spyOn(console, "error").mockImplementation(() => {});
    ok = true;
    startPublicSiteRefresh(payload, 1e9);
    await sendChanges();
    sent.length = order.length = 0;
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("waits for the commit, then names both the old and the new site", async () => {
    await save("pages", { doc: { site: 2 }, previousDoc: { site: { domain: "old.test" } } }, "t1");
    expect(sent).toEqual([]);
    await payload.db.commitTransaction("t1");
    expect(order).toEqual(["commit", "send"]);
    expect(sent).toEqual([{ hosts: ["site2.test", "old.test"] }]);
  });
  it("says nothing about a draft, a new picture, or a save that was undone", async () => {
    await save("pages", { doc: { site: 2 }, req: { query: { draft: "true" } } });
    await save("media", { doc: { site: 2 }, operation: "create" });
    await save("pages", { doc: { site: 2 } }, "t2");
    await payload.db.rollbackTransaction("t2");
    await payload.db.commitTransaction("t2");
    expect(sent).toEqual([]);
  });
  it("covers a deleted page", async () => {
    await hooksOf("pages").afterDelete![0]({ doc: { site: 3 }, req: { payload, query: {} } } as never);
    expect(sent).toEqual([{ hosts: ["site3.test"] }]);
  });
  it("keeps what the public site did not hear and sends it with the next message", async () => {
    ok = false;
    await save("pages", { doc: { site: 4 } });
    ok = true;
    await sendChanges();
    expect(sent).toEqual([{ hosts: ["site4.test"] }]);
    await sendChanges();
    expect(sent[1]).toEqual({ hosts: [] });
  });
});
