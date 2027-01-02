import type { CollectionAfterChangeHook, CollectionAfterDeleteHook, CollectionConfig, Config, Payload, PayloadRequest } from "payload";

import { siteSettingsOf } from "../plugins/siteSettings";
import { changesLiveSite, isDraftRequest } from "../workflow/rules";

// The public site saves its finished pages (apps/web/server/utils/savedPages.ts) and needs to hear when they are out of date.
// This tells it, for every collection visitors can see, which sites changed:
//  - only after the change is really stored. A hook runs before the database commits, and a page built in between would be saved
//    with the old content and stay;
//  - until it has been heard. What could not be delivered is kept and sent again, with a message every half minute in any case, which
//    also tells the public site that it is connected (it saves nothing before that).
//
// Numbers that change with every sign-up (how many signed, places left) clear no page. They are reported by the path the website asks
// them at (./live), at most once a second however many people sign up.

const CORE = ["sites", "pages", "media", "redirects", "forms"];

/** Whether visitors can see what this collection holds. People's own details (sign-ups, orders) never appear on a page. */
export function shownOnSite(collection: { slug: string; custom?: unknown }): boolean {
  if (CORE.includes(collection.slug)) return true;
  const settings = siteSettingsOf(collection);
  if (settings) return settings.publicFields.length > 0;
  const meta = (collection.custom as { polysite?: { module?: unknown; personalData?: unknown } } | undefined)?.polysite;
  return Boolean(meta?.module) && !meta?.personalData;
}

interface Changed {
  all: boolean;
  hosts: Set<string>;
  live: Set<string>;
}
const nothing = (): Changed => ({ all: false, hosts: new Set(), live: new Set() });
const add = (to: Changed, from: Changed) => {
  to.all ||= from.all;
  for (const host of from.hosts) to.hosts.add(host);
  for (const path of from.live) to.live.add(path);
};

let unsent = nothing();
let failing = false;
const uncommitted = new Map<string, Changed>();

/** Sends what is waiting. Returns whether the public site answered. */
export async function sendChanges(): Promise<boolean> {
  const url = process.env.NUXT_REVALIDATE_URL;
  if (!url) return false;
  const batch = unsent;
  unsent = nothing();
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", "x-revalidate-secret": process.env.REVALIDATE_SECRET || "" },
      body: JSON.stringify(batch.all ? {} : { hosts: [...batch.hosts], live: [...batch.live] }),
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) throw new Error(`it answered ${res.status}`);
    failing = false;
    return true;
  } catch (err) {
    add(unsent, batch);
    // Once, not every half minute.
    if (!failing) console.error("Could not tell the public site that something changed; trying again every 30 seconds:", err instanceof Error ? err.message : err);
    failing = true;
    return false;
  }
}

const LIVE_EVERY_MS = 1_000;
let lastLive = 0;
let liveTimer: NodeJS.Timeout | undefined;

/** Reports that the answer at this path (`form-intake/12/count`) is out of date. Call it once the change is stored. */
export function liveChanged(path: string): void {
  if (!process.env.NUXT_REVALIDATE_URL) return;
  unsent.live.add(path);
  liveTimer ??= setTimeout(() => {
    liveTimer = undefined;
    lastLive = Date.now();
    void sendChanges();
  }, Math.max(0, lastLive + LIVE_EVERY_MS - Date.now())).unref();
}

async function domainOf(site: unknown, req: PayloadRequest): Promise<string | null> {
  if (site == null) return null;
  if (typeof site === "object" && typeof (site as { domain?: unknown }).domain === "string") return (site as { domain: string }).domain;
  const id = typeof site === "object" ? (site as { id?: number | string }).id : (site as number | string);
  if (id == null) return null;
  const found = await req.payload.findByID({ collection: "sites", id, depth: 0, overrideAccess: true, req }).catch(() => null);
  return found?.domain ?? null;
}

async function noteChange(slug: string, docs: unknown[], req: PayloadRequest): Promise<void> {
  if (!process.env.NUXT_REVALIDATE_URL) return;
  const changed = nothing();
  for (const doc of docs as Array<Record<string, unknown> | undefined>) {
    if (!doc || Object.keys(doc).length === 0) continue;
    const domain = slug === "sites" ? (doc.domain as string | undefined) : await domainOf(doc.site, req);
    if (domain) changed.hosts.add(domain);
    else changed.all = true; // not tied to one site, or its site can't be read: every site
  }
  await sendWhenStored(changed, req);
}

async function sendNow(changed: Changed): Promise<void> {
  for (const path of changed.live) liveChanged(path);
  if (!changed.all && changed.hosts.size === 0) return;
  add(unsent, { ...changed, live: new Set() });
  await sendChanges();
}

async function sendWhenStored(changed: Changed, req: PayloadRequest): Promise<void> {
  const transaction = await req.transactionID;
  if (transaction == null) return sendNow(changed);
  const waiting = uncommitted.get(String(transaction)) ?? nothing();
  add(waiting, changed);
  uncommitted.set(String(transaction), waiting);
}

function countSignatures(collection: CollectionConfig): CollectionConfig {
  const note = async (doc: { form?: unknown }, req: PayloadRequest) => {
    const form = doc.form && typeof doc.form === "object" ? (doc.form as { id?: unknown }).id : doc.form;
    if (form != null) await sendWhenStored({ ...nothing(), live: new Set([`form-intake/${form}/count`]) }, req);
  };
  const afterChange: CollectionAfterChangeHook = async ({ doc, operation, req }) => {
    if (operation === "create") await note(doc, req);
  };
  const afterDelete: CollectionAfterDeleteHook = async ({ doc, req }) => note(doc, req);
  return {
    ...collection,
    hooks: { ...collection.hooks, afterChange: [...(collection.hooks?.afterChange ?? []), afterChange], afterDelete: [...(collection.hooks?.afterDelete ?? []), afterDelete] },
  };
}

/** Applied after every other plugin, so their collections are included. Adds no field and no table. */
export function publicSiteRefreshPlugin(config: Config): Config {
  const watch = (collection: CollectionConfig): CollectionConfig => {
    if (collection.slug === "form-submissions") return countSignatures(collection);
    if (!shownOnSite(collection)) return collection;
    const { slug } = collection;
    const afterChange: CollectionAfterChangeHook = async ({ doc, previousDoc, operation, req }) => {
      if (!changesLiveSite({ isDraftSave: isDraftRequest(req.query) })) return;
      // No page can show a picture that was only just uploaded.
      if (slug === "media" && operation === "create") return;
      await noteChange(slug, [doc, previousDoc], req);
    };
    const afterDelete: CollectionAfterDeleteHook = async ({ doc, req }) => {
      await noteChange(slug, [doc], req);
    };
    return {
      ...collection,
      hooks: {
        ...collection.hooks,
        afterChange: [...(collection.hooks?.afterChange ?? []), afterChange],
        afterDelete: [...(collection.hooks?.afterDelete ?? []), afterDelete],
      },
    };
  };
  return { ...config, collections: (config.collections ?? []).map(watch) };
}

/** Called once at boot. Sends each change when its transaction has been committed, and keeps the half-minute message going. */
export function startPublicSiteRefresh(payload: Payload, everyMs = 30_000): void {
  const db = payload.db;
  const commit = db.commitTransaction.bind(db);
  const rollback = db.rollbackTransaction.bind(db);
  db.commitTransaction = async (id) => {
    const key = String(await id);
    await commit(id);
    const changed = uncommitted.get(key);
    if (!changed) return;
    uncommitted.delete(key);
    await sendNow(changed);
  };
  db.rollbackTransaction = async (id) => {
    uncommitted.delete(String(await id));
    await rollback(id);
  };

  const g = globalThis as { __polysiteRefresh?: NodeJS.Timeout };
  if (g.__polysiteRefresh) clearInterval(g.__polysiteRefresh);
  g.__polysiteRefresh = setInterval(() => void sendChanges(), everyMs).unref();
  // Changes made while this server was off (a restored backup, a migration) are unknown, so everything is cleared once.
  unsent.all = true;
  void sendChanges();
}
