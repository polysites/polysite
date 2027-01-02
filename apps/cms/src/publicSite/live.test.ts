import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Config, Endpoint, PayloadRequest } from "payload";

import { LIVE_HEADER, liveEndpointsPlugin } from "./live";

describe("answers the website may keep", () => {
  let status = 200;
  const seen: unknown[] = [];
  const endpoint = (custom?: Endpoint["custom"]): Endpoint => ({
    path: "/x/:id",
    method: "get",
    custom,
    handler: async (req) => {
      seen.push(req.context.forWebsite);
      return Response.json({ ok: true }, { status });
    },
  });
  const call = async (secret?: string, custom: Endpoint["custom"] = { polysite: { live: { seconds: 5, tokenKey: () => "k" } } }) => {
    const [built] = liveEndpointsPlugin({ endpoints: [endpoint(custom)] } as Config).endpoints!;
    const res = await built.handler({ headers: new Headers(secret === undefined ? {} : { [LIVE_HEADER]: secret }), context: {} } as PayloadRequest);
    return res.headers.get(LIVE_HEADER);
  };
  beforeEach(() => {
    status = 200;
    seen.length = 0;
    vi.stubEnv("REVALIDATE_SECRET", "right");
  });
  afterEach(() => vi.unstubAllEnvs());

  it("hands the keys to the website only", async () => {
    expect(JSON.parse((await call("right"))!)).toEqual({ seconds: 5, tokenKey: Buffer.from("k").toString("base64") });
    for (const secret of [undefined, "", "wrong", "righ", "right2"]) expect(await call(secret)).toBe("null");
    expect(seen).toEqual([true, undefined, undefined, undefined, undefined, undefined]);
    vi.stubEnv("REVALIDATE_SECRET", "");
    expect(await call("")).toBe("null");
  });

  it("lets a missing thing be kept briefly, a failure not at all, and leaves other endpoints alone", async () => {
    status = 404;
    expect(JSON.parse((await call("right"))!).seconds).toBe(60);
    status = 503;
    expect(await call("right")).toBe("null");
    expect(await call("right", {})).toBeNull();
  });
});
