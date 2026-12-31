// Saves each finished page for Caddy to send. What may be saved, and how: server/utils/savedPages.ts.
import { asTemplate, lifetimeOf, savedHost, savedName, savedPages, type HeaderBag } from "../utils/savedPages";

const PASSED_ON = ["host", "x-forwarded-host", "x-forwarded-proto"];
const RETRY_SECONDS = 60;

export default defineNitroPlugin((nitroApp) => {
  if (!savedPages.open() || import.meta.dev) return;
  const ports = [...(process.env.SITE_DOMAIN ?? "").matchAll(/:(\d+)/g)].map((m) => m[1]);

  // A page built while the CMS didn't answer can look finished and still miss its menu or its news.
  const cms = useRuntimeConfig().apiBaseInternal as string;
  const failed = (request: unknown) => {
    if (String((request as Request)?.url ?? request).startsWith(cms)) savedPages.distrust();
  };
  globalThis.$fetch = globalThis.$fetch.create({
    onRequestError: ({ request }) => failed(request),
    onResponseError: ({ request, response }) => {
      if (response.status === 429 || response.status >= 500) failed(request);
    },
  }) as typeof globalThis.$fetch;

  nitroApp.hooks.hook("request", (event) => {
    event.context.savedPagesToken = savedPages.token();
  });

  nitroApp.hooks.hook("afterResponse", (event, response) => {
    if (event.method !== "GET" || getResponseStatus(event) !== 200 || typeof response?.body !== "string") return;
    const url = event.node.req.originalUrl ?? event.path;
    const name = savedName(url);
    const host = savedHost(getRequestHeader(event, "host"), ports);
    const headers = event.node.res.getHeaders() as HeaderBag;
    const type = String(headers["content-type"] ?? "");
    if (!name || !host || !type.startsWith(name.endsWith("/_payload.json") ? "application/json" : "text/html")) return;
    const seconds = lifetimeOf(headers);
    const content = name.endsWith("/_payload.json") ? response.body : asTemplate(response.body, headers);
    if (!seconds || content === null) return;
    const asked = Object.fromEntries(PASSED_ON.flatMap((h) => { const v = getRequestHeader(event, h); return v ? [[h, v]] : []; }));
    savedPages.save(name, content, { host, url, headers: asked, expires: Date.now() + seconds * 1000 }, event.context.savedPagesToken);
  });

  // A page whose time is up is built again and replaced, and the old one stays until that works: with the CMS down, visitors still see it.
  let busy = false;
  setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      for (const [key, entry] of [...savedPages.files]) {
        if (entry.expires > Date.now()) continue;
        const status = await nitroApp.localFetch(entry.url, { headers: entry.headers }).then((r) => r.status, () => 500);
        if (savedPages.files.get(key) !== entry) continue; // replaced or cleared meanwhile
        if (status >= 300 && status < 500 && status !== 429) savedPages.remove(key);
        else entry.expires = Date.now() + RETRY_SECONDS * 1000;
      }
    } finally {
      busy = false;
    }
  }, 5_000).unref();
});
