// Finished pages saved as files, which the proxy (Caddy) sends by itself: a visit to a saved page reaches neither this app nor the CMS.
// This app writes them (server/plugins/savedPages.ts), and the CMS says when they are out of date (server/api/revalidate.post.ts).
// The Caddyfile finds them by the same names: <root>/<host><path>.html for a page ("/.html" for the home page), and
// <root>/<host><path>/_payload.json for the data a click inside the site loads.
import { mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";

// Caddy's `templates` runs what stands between these two marks each time it sends the file. The Caddyfile has the same pair.
const OPEN = "[[polysite:";
const CLOSE = ":polysite]]";
// The security code (CSP nonce) must differ on every view, so a saved page holds this in its place.
const NONCE = `${OPEN} placeholder "http.request.uuid" ${CLOSE}`;

const DAY = 24 * 60 * 60;
// shortcut: beyond this many files nothing more is saved until the next clear, raise it for a site with more addresses than that
const MAX_FILES = 50_000;

// Sent by the connection or by Caddy itself, or only true of the first visit.
const NOT_KEPT = new Set(["connection", "content-encoding", "content-length", "content-type", "date", "etag", "keep-alive", "last-modified", "transfer-encoding", "vary"]);

export type HeaderBag = Record<string, string | number | string[] | undefined>;

/** The file a request is saved under, relative to its site's folder, or null when its answer must not be saved. */
export function savedName(url: string): string | null {
  const cut = url.indexOf("?");
  const raw = cut < 0 ? url : url.slice(0, cut);
  const query = cut < 0 ? "" : url.slice(cut + 1);
  const isPayload = raw.endsWith("/_payload.json");
  // Anything after "?" can change the page (a search, a private preview). Only Nuxt's own build number is let through.
  if (query && !(isPayload && /^_b=[\w-]*$/.test(query))) return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return null;
  }
  if (isPayload ? decoded === "/_payload.json" : decoded === "/") return isPayload ? decoded : "/.html";
  const parts = decoded.split("/").slice(1);
  // eslint-disable-next-line no-control-regex
  const safe = parts.every((p) => p !== "" && !p.startsWith(".") && Buffer.byteLength(p) <= 200 && !/[\\*?[\]{}:"\u0000-\u001f\u007f]/.test(p));
  if (!decoded.startsWith("/") || !safe || decoded.length > 1000) return null;
  return isPayload ? decoded : `${decoded}.html`;
}

/** The folder of a Host header, or null. A port nobody configured is refused: it would end up in the page's own links. */
export function savedHost(header: string | undefined, ports: string[]): string | null {
  const m = /^([a-z0-9]([a-z0-9.-]*[a-z0-9])?)(?::(\d+))?$/.exec((header ?? "").toLowerCase());
  if (!m || m[1].includes("..") || (m[3] && !ports.includes(m[3]))) return null;
  return m[1];
}

/** How long an answer may be kept, in seconds; 0 means never. A page says so with an ordinary Cache-Control header. */
export function lifetimeOf(headers: HeaderBag): number {
  if (headers["set-cookie"]) return 0;
  const control = String(headers["cache-control"] ?? "");
  if (/no-store|no-cache|private/i.test(control)) return 0;
  const shared = /s-maxage=(\d+)/i.exec(control);
  return shared ? Math.min(Number(shared[1]), DAY) : DAY;
}

/** The text of a saved page: its response headers and security codes become instructions Caddy runs on every view. Null if it can't be saved. */
export function asTemplate(html: string, headers: HeaderBag): string | null {
  // A page whose own text holds the mark could give Caddy instructions. It is served by this app, as before.
  if (html.includes(OPEN)) return null;
  const nonce = /'nonce-([^']+)'/.exec(String(headers["content-security-policy"] ?? ""))?.[1];
  if (!nonce && /\snonce=/.test(html)) return null;
  let top = "";
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined || NOT_KEPT.has(name)) continue;
    const text = Array.isArray(value) ? value.join(", ") : String(value);
    if (text.includes(OPEN) || text.includes(CLOSE)) return null;
    const parts = nonce ? text.split(nonce) : [text];
    const expression = parts.map((p) => JSON.stringify(p)).join(' (placeholder "http.request.uuid") ');
    top += `${OPEN} .RespHeader.Set ${JSON.stringify(name)} (print ${expression}) ${CLOSE}`;
  }
  return top + (nonce ? html.replaceAll(nonce, NONCE) : html);
}

export interface Saved {
  host: string;
  url: string;
  /** What the page was asked for with, to ask for it again when its time is up. */
  headers: Record<string, string>;
  expires: number;
}

export class SavedPages {
  /** Set by the first message from the CMS. Without that link nobody would say when a page is out of date, so nothing is saved. */
  linked = false;
  readonly files = new Map<string, Saved>();
  private changes = 0;
  private ready = false;
  private trash = 0;

  constructor(private readonly root: string) {}

  /** Starts empty: pages from before a restart may belong to an older build, or have missed a change. False if the folder can't be used. */
  open(): boolean {
    try {
      mkdirSync(this.root, { recursive: true });
      for (const name of readdirSync(this.root)) rmSync(path.join(this.root, name), { recursive: true, force: true });
      this.ready = true;
    } catch (err) {
      console.warn(`[saved pages] ${this.root} can't be written, so every page is built on request:`, (err as Error).message);
    }
    return this.ready;
  }

  /** Taken before a page is built and handed back when saving it: if anything changed or failed in between, the page is not kept. */
  token(): number {
    return this.changes;
  }

  /** Something went wrong while pages were being built: none of those is worth keeping. */
  distrust(): void {
    this.changes++;
  }

  save(name: string, content: string, entry: Saved, token: number | undefined): boolean {
    if (!this.ready || !this.linked || token !== this.changes) return false;
    const key = entry.host + name;
    if (!this.files.has(key) && this.files.size >= MAX_FILES) return false;
    const file = path.join(this.root, key);
    try {
      mkdirSync(path.dirname(file), { recursive: true });
      // Written beside it, then renamed: Caddy never sees half a page.
      const part = path.join(this.root, ".part");
      writeFileSync(part, content);
      renameSync(part, file);
    } catch (err) {
      console.warn(`[saved pages] could not save ${key}:`, (err as Error).message);
      return false;
    }
    this.files.set(key, entry);
    return true;
  }

  remove(key: string): void {
    this.files.delete(key);
    rmSync(path.join(this.root, key), { force: true });
  }

  /** Forgets the pages of these sites, or of all. They are gone the moment this returns. */
  clear(hosts?: string[]): void {
    this.changes++;
    if (!this.ready) return;
    const present = readdirSync(this.root).filter((n) => !n.startsWith("."));
    const chosen = hosts ? present.filter((n) => hosts.includes(n)) : present;
    for (const host of chosen) {
      const old = path.join(this.root, `.old-${process.pid}-${this.trash++}`);
      renameSync(path.join(this.root, host), old);
      void rm(old, { recursive: true, force: true }).catch(() => {});
    }
    for (const [key, entry] of this.files) if (chosen.includes(entry.host)) this.files.delete(key);
  }
}

// Beside the built files, in the folder Caddy already reads. The same in development, where nothing is saved but leftovers are removed.
export const savedPages = new SavedPages(process.env.POLYSITE_SAVED_PAGES_DIR || "/app/.output/public/_pages");
