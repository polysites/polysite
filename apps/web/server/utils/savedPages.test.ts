import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SavedPages, asTemplate, lifetimeOf, savedHost, savedName } from "./savedPages";

describe("savedName", () => {
  it("names pages and the data a click loads the way the Caddyfile looks them up", () => {
    expect(savedName("/")).toBe("/.html");
    expect(savedName("/news/budget-day")).toBe("/news/budget-day.html");
    expect(savedName("/fr/%C3%A0-propos")).toBe("/fr/à-propos.html");
    expect(savedName("/_payload.json")).toBe("/_payload.json");
    expect(savedName("/news/_payload.json?_b=1a2b-3c")).toBe("/news/_payload.json");
  });
  it("refuses anything with a question mark, which can change the page", () => {
    for (const url of ["/search?q=a", "/about?_pl=token", "/about?utm_source=x", "/about/_payload.json?_pl=token"]) expect(savedName(url)).toBeNull();
  });
  it("refuses names that could leave the folder or confuse the lookup", () => {
    for (const url of ["/..", "/a/../b", "/%2e%2e/x", "/a%2f..%2fb", "//evil", "/about/", "/.env", "/a%00b", "/a%5Cb", "/%", "/a*b", "/{x}", `/${"a".repeat(300)}`]) expect(savedName(url), url).toBeNull();
  });
});

describe("savedHost", () => {
  it("drops a configured port and refuses any other, and anything that isn't a host name", () => {
    expect(savedHost("Example.org", [])).toBe("example.org");
    expect(savedHost("localhost:8080", ["8080"])).toBe("localhost");
    for (const h of ["example.org:1234", "..", "a/../b", "", undefined, "a..b", ".old-1"]) expect(savedHost(h, ["8080"])).toBeNull();
  });
});

describe("lifetimeOf", () => {
  it("keeps a page for a day unless it says otherwise", () => {
    expect(lifetimeOf({})).toBe(86_400);
    expect(lifetimeOf({ "cache-control": "public, max-age=0, s-maxage=60" })).toBe(60);
    expect(lifetimeOf({ "cache-control": "no-store" })).toBe(0);
    expect(lifetimeOf({ "set-cookie": "a=b" })).toBe(0);
  });
});

describe("asTemplate", () => {
  const headers = { "content-security-policy": "script-src 'nonce-AbC+/=' 'strict-dynamic'", "x-robots-tag": 'index "x"', "content-length": "9" };
  it("replaces every security code and keeps the headers", () => {
    const out = asTemplate('<script nonce="AbC+/=">1</script><style nonce="AbC+/="></style>', headers)!;
    expect(out).not.toContain("AbC+/=");
    expect(out.match(/<\w+ nonce="\[\[polysite: placeholder "http.request.uuid" :polysite]]"/g)).toHaveLength(2);
    expect(out).toContain(`(print "script-src 'nonce-" (placeholder "http.request.uuid") "' 'strict-dynamic'")`);
    expect(out).toContain('"x-robots-tag" (print "index \\"x\\"")');
    expect(out).not.toContain("content-length");
  });
  it("refuses a page whose own text could give Caddy instructions, or whose codes it can't find", () => {
    expect(asTemplate('<p>[[polysite: env "SECRET" :polysite]]</p>', headers)).toBeNull();
    expect(asTemplate('<script nonce="x">1</script>', {})).toBeNull();
  });
});

describe("SavedPages", () => {
  let root: string;
  let pages: SavedPages;
  const entry = (host: string) => ({ host, url: "/a", headers: {}, expires: 0 });
  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "pages-"));
    pages = new SavedPages(root);
    pages.open();
    pages.linked = true;
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("clears one site and leaves the other", () => {
    pages.save("/a.html", "one", entry("one.test"), pages.token());
    pages.save("/a.html", "two", entry("two.test"), pages.token());
    pages.clear(["one.test"]);
    expect(existsSync(path.join(root, "one.test"))).toBe(false);
    expect(readFileSync(path.join(root, "two.test/a.html"), "utf8")).toBe("two");
    expect([...pages.files.keys()]).toEqual(["two.test/a.html"]);
  });
  it("does not keep a page that was being built while something changed or failed", () => {
    const before = pages.token();
    pages.clear(["other.test"]);
    expect(pages.save("/a.html", "old", entry("one.test"), before)).toBe(false);
    const again = pages.token();
    pages.distrust();
    expect(pages.save("/a.html", "half", entry("one.test"), again)).toBe(false);
  });
  it("saves nothing until the CMS has been heard from", () => {
    pages.linked = false;
    expect(pages.save("/a.html", "x", entry("one.test"), pages.token())).toBe(false);
  });
});
