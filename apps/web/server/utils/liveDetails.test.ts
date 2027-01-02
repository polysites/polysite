import { createHash, createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";

import { forVisitor, type LiveAnswer, LiveDetails } from "./liveDetails";

function fakeRedis() {
  const data = new Map<string, string>();
  return {
    data,
    down: false,
    async mget(keys: string[]) {
      if (this.down) throw new Error("down");
      return keys.map((k) => data.get(k) ?? null);
    },
    async set(key: string, value: string) {
      if (this.down) throw new Error("down");
      data.set(key, value);
    },
  };
}
const answer = (n: number, seconds = 60): LiveAnswer => ({ status: 200, body: { n }, kept: { seconds } });
const PATH = "event-intake/7";

describe("LiveDetails", () => {
  it("asks the CMS once, then again only after a change to that path, that site, or everything", async () => {
    const live = new LiveDetails(fakeRedis());
    let n = 0;
    const ask = vi.fn(async () => answer(++n));
    const see = async (host = "a.test") => ((await live.get(host, PATH, true, ask))!.body as { n: number }).n;
    expect([await see(), await see(), await see()]).toEqual([1, 1, 1]);
    await live.changed({ hosts: [], paths: ["event-intake/8"] });
    await live.changed({ hosts: ["b.test"] });
    expect(await see()).toBe(1);
    await live.changed({ hosts: [], paths: [PATH] });
    expect([await see(), await see()]).toEqual([2, 2]);
    await live.changed({ hosts: ["a.test"] });
    expect(await see()).toBe(3);
    await live.changed({});
    expect(await see()).toBe(4);
    expect(await see("b.test")).toBe(5); // a site never sees another site's answer
  });

  it("does not keep an answer that was on its way while something changed", async () => {
    const live = new LiveDetails(fakeRedis());
    await live.get("a.test", PATH, true, async () => {
      await live.changed({ hosts: [], paths: [PATH] });
      return answer(1);
    });
    expect((await live.get("a.test", PATH, true, async () => answer(2)))!.body).toEqual({ n: 2 });
  });

  it("asks once for a crowd", async () => {
    const live = new LiveDetails(fakeRedis());
    const ask = vi.fn(async () => (await new Promise((r) => setTimeout(r, 20)), answer(1)));
    await Promise.all(Array.from({ length: 50 }, () => live.get("a.test", PATH, true, ask)));
    expect(ask).toHaveBeenCalledTimes(1);
  });

  it("gives everyone their own answer when the CMS says it may not be shared", async () => {
    const redis = fakeRedis();
    const live = new LiveDetails(redis);
    let n = 0;
    const ask = async (): Promise<LiveAnswer> => (await new Promise((r) => setTimeout(r, 5)), { status: 200, body: ++n });
    const got = await Promise.all([1, 2, 3].map(() => live.get("a.test", PATH, true, ask)));
    expect(new Set(got.map((a) => a!.body)).size).toBe(3);
    expect(redis.data.size).toBe(0);
  });

  it("shows the last known answer while the CMS is down, and nothing when there is none", async () => {
    vi.useFakeTimers();
    const live = new LiveDetails(fakeRedis());
    const down = vi.fn(async () => { throw new Error("refused"); });
    await live.get("a.test", PATH, true, async () => answer(1, 60));
    vi.advanceTimersByTime(61_000);
    expect((await live.get("a.test", PATH, true, down))!.body).toEqual({ n: 1 });
    await live.get("a.test", PATH, true, down);
    expect(down).toHaveBeenCalledTimes(1); // the next visitors don't wait for it
    expect(await live.get("a.test", "event-intake/9", true, down)).toBeNull();
    vi.advanceTimersByTime(31_000);
    expect((await live.get("a.test", PATH, true, async () => answer(2)))!.body).toEqual({ n: 2 });
    vi.useRealTimers();
  });

  it("shows the last known answer after a second when the CMS is slow, and the new one once it is there", async () => {
    vi.useFakeTimers();
    const live = new LiveDetails(fakeRedis());
    await live.get("a.test", PATH, true, async () => answer(1));
    await live.changed({ hosts: [], paths: [PATH] });
    const slow = vi.fn(() => new Promise<LiveAnswer>((r) => setTimeout(r, 4_000, answer(2))));
    const got = live.get("a.test", PATH, true, slow);
    await vi.advanceTimersByTimeAsync(1_100);
    expect((await got)!.body).toEqual({ n: 1 });
    await vi.advanceTimersByTimeAsync(3_000);
    expect((await live.get("a.test", PATH, true, slow))!.body).toEqual({ n: 2 });
    expect(slow).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
  });

  it("asks the CMS every time without Redis, or before the CMS has been heard from", async () => {
    const redis = fakeRedis();
    const live = new LiveDetails(redis);
    let n = 0;
    const ask = async () => answer(++n);
    await live.get("a.test", PATH, false, ask);
    await live.get("a.test", PATH, false, ask);
    redis.down = true;
    await live.get("a.test", PATH, true, ask);
    await expect(live.changed({})).resolves.toBeUndefined();
    expect(n).toBe(3);
  });
});

describe("forVisitor", () => {
  const key = Buffer.from("a key");
  const kept = { seconds: 60, tokenKey: key.toString("base64"), puzzleKey: key.toString("base64") };
  const mac = (text: string, as: "hex" | "base64url") => createHmac("sha256", key).update(text).digest(as);

  it("signs a token and a puzzle the way the CMS checks them, new for each visitor, and never shows the keys", () => {
    const shared: LiveAnswer = { status: 200, body: { id: 12, token: "old", captcha: { provider: "altcha", challenge: {} } }, kept };
    const one = forVisitor(shared, "form-intake/12", 1_000_000) as { token: string; captcha: { challenge: { salt: string; challenge: string; signature: string; maxnumber: number } } };
    const two = forVisitor(shared, "form-intake/12", 1_000_000) as typeof one;
    expect(one.token).toBe(`1000000.${mac("12.1000000", "base64url")}`);
    const c = one.captcha.challenge;
    expect(c.salt).toMatch(/^[0-9a-f]{24}\?form=12&expires=1600$/);
    expect(c.signature).toBe(mac(c.challenge, "hex"));
    let answer = 0;
    while (createHash("sha256").update(c.salt + answer).digest("hex") !== c.challenge) answer++;
    expect(answer).toBeLessThanOrEqual(c.maxnumber);
    expect(two.captcha.challenge.challenge).not.toBe(c.challenge);
    expect(JSON.stringify(one)).not.toContain(kept.tokenKey);
  });

  it("leaves other answers as they are", () => {
    expect(forVisitor({ status: 200, body: { count: 3 }, kept: { seconds: 60 } }, "form-intake/12/count")).toEqual({ count: 3 });
    expect(forVisitor({ status: 404, body: { message: "Event not found." }, kept }, "event-intake/1")).toEqual({ message: "Event not found." });
  });
});
