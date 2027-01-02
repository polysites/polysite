// What a page asks for after it has loaded: /_live/form-intake/12, /_live/event-intake/7. See server/utils/liveDetails.ts.
import { forVisitor, liveDetails, type Kept, type LiveAnswer } from "../../utils/liveDetails";
import { savedPages } from "../../utils/savedPages";

const PATH = /^[a-z]+(-[a-z]+)*\/[1-9]\d{0,14}(\/[a-z]+)?$/;

export default defineEventHandler(async (event) => {
  setResponseHeader(event, "Cache-Control", "no-store");
  const path = getRouterParam(event, "path") ?? "";
  // The same site the CMS would pick for this request.
  const asked = getRequestHeader(event, "x-forwarded-host") ?? getRequestHeader(event, "host") ?? "";
  const host = asked.split(",")[0]!.trim().toLowerCase().replace(/:\d+$/, "");
  if (!PATH.test(path) || !/^[a-z0-9.-]{1,253}$/.test(host)) throw createError({ statusCode: 404, statusMessage: "Not Found" });

  const { apiBaseInternal, revalidateSecret } = useRuntimeConfig();
  const ask = async (): Promise<LiveAnswer> => {
    const res = await fetch(`${apiBaseInternal}/${path}`, {
      headers: { "x-forwarded-host": host, "x-forwarded-for": getRequestHeader(event, "x-forwarded-for") ?? "", "x-polysite-live": String(revalidateSecret ?? "") },
      signal: AbortSignal.timeout(5_000),
    });
    const mark = res.headers.get("x-polysite-live");
    // Only answers the CMS offers for this. This address is not a second way to the rest of its API.
    if (!mark) return { status: 404, body: { message: "Not found." } };
    if (res.status === 429 || res.status >= 500) throw new Error(`the CMS answered ${res.status}`);
    const kept = JSON.parse(mark) as Kept | null;
    return { status: res.status, body: await res.json(), ...(kept ? { kept } : {}) };
  };

  const answer = await liveDetails.get(host, path, savedPages.linked, ask);
  if (!answer) {
    setResponseStatus(event, 503);
    return { message: "This isn't available right now. Please try again in a moment." };
  }
  setResponseStatus(event, answer.status);
  return forVisitor(answer, path);
});
