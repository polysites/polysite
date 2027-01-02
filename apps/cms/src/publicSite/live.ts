import { timingSafeEqual } from "node:crypto";
import type { Config, Endpoint } from "payload";

// Some public answers may be kept by the website and shown to everyone who asks (apps/web/server/utils/liveDetails.ts). An endpoint
// says so on itself, a plugin's too:
//
//   custom: { polysite: { live: { seconds: 60, tokenKey: () => key } } }
//
// `seconds` is the longest it may be kept if nobody reports a change (kit.liveChanged, or ./refresh for a whole site). `tokenKey` and
// `puzzleKey` sign the parts that must be new for each visitor, so the website can make those itself. They go only to the website,
// which shows the secret it shares with the CMS, and should be good for nothing else.

export interface LiveOptions {
  seconds: number;
  tokenKey?: () => string | Buffer;
  puzzleKey?: () => string | Buffer;
}

export const LIVE_HEADER = "x-polysite-live";
const NOTHING_THERE_SECONDS = 60;

function isWebsite(headers: Headers): boolean {
  const secret = Buffer.from(process.env.REVALIDATE_SECRET || "");
  const given = Buffer.from(headers.get(LIVE_HEADER) ?? "");
  return secret.length > 0 && secret.length === given.length && timingSafeEqual(secret, given);
}

function shared(endpoint: Endpoint, live: LiveOptions): Endpoint {
  return {
    ...endpoint,
    handler: async (req) => {
      const website = isWebsite(req.headers);
      // The website asks once for many visitors, and wants today's numbers: no per-address limit, nothing remembered.
      if (website) req.context = { ...req.context, forWebsite: true };
      const res = await endpoint.handler(req);
      const kept = {
        seconds: res.status === 200 ? live.seconds : NOTHING_THERE_SECONDS,
        ...(live.tokenKey ? { tokenKey: Buffer.from(live.tokenKey()).toString("base64") } : {}),
        ...(live.puzzleKey ? { puzzleKey: Buffer.from(live.puzzleKey()).toString("base64") } : {}),
      };
      res.headers.set(LIVE_HEADER, JSON.stringify(website && (res.status === 200 || res.status === 404) ? kept : null));
      return res;
    },
  };
}

/** Applied last, so the plugins' endpoints are included. */
export function liveEndpointsPlugin(config: Config): Config {
  const offered = (e: Endpoint) => (e.custom as { polysite?: { live?: LiveOptions } } | undefined)?.polysite?.live;
  return { ...config, endpoints: config.endpoints?.map((e) => (offered(e) ? shared(e, offered(e)!) : e)) };
}
