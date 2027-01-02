// The CMS calls this when something visitors can see has changed (apps/cms/src/publicSite/refresh.ts). The body names the sites,
// `{ "hosts": ["example.org"] }`; without it every site is cleared. An empty list clears nothing: it is how the CMS shows, every
// half minute, that it is connected, and until the first message no page is saved. `live` names numbers that changed without changing
// a page, such as the places left at an event.
import { liveDetails } from "../utils/liveDetails";
import { savedPages } from "../utils/savedPages";

export default defineEventHandler(async (event) => {
  const config = useRuntimeConfig();
  const providedSecret = getHeader(event, "x-revalidate-secret");

  if (!config.revalidateSecret || providedSecret !== config.revalidateSecret) {
    throw createError({ statusCode: 401, statusMessage: "Unauthorized" });
  }

  const body = await readBody<{ hosts?: unknown; live?: unknown } | undefined>(event).catch(() => undefined);
  const hosts = Array.isArray(body?.hosts) ? body.hosts.map((h) => String(h).toLowerCase().split(":")[0]) : undefined;
  const paths = Array.isArray(body?.live) ? body.live.map(String) : [];
  if (hosts?.length !== 0 || paths.length) await liveDetails.changed({ hosts, paths });
  savedPages.linked = true;
  if (hosts?.length === 0) return { revalidated: false };

  savedPages.clear(hosts);
  // Small answers modules keep for a few minutes, such as the sitemap's list.
  await useStorage("cache").clear();
  return { revalidated: true };
});
