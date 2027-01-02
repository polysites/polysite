import { createHash, createHmac, randomBytes, randomInt, randomUUID } from "node:crypto";
import { Redis } from "ioredis";

// The small things on a page that are asked for after it has loaded, because they change or belong to one visitor: a form's fields,
// how many have signed, the places left at an event. The browser asks /_live/<path>; the answer comes from Redis, so however many
// people look, the CMS is asked once and again only after a change. Which CMS answers may be kept, and for how long, is the CMS's
// to say (apps/cms/src/publicSite/live.ts).
//
// Nothing here is the record of anything: the CMS and its database are. Without Redis every question goes to the CMS.
//
// A kept answer carries the "versions" that were current BEFORE the CMS was asked, and a change gives its site or path a new version.
// So an answer that was on its way while something changed counts as old, with several web services too, and an old answer is still
// there to show if the CMS can't be reached.

/** What the CMS says about an answer that may be kept. The keys are for making each visitor's own token and puzzle (below). */
export interface Kept {
  seconds: number;
  tokenKey?: string;
  puzzleKey?: string;
}

export interface LiveAnswer {
  status: number;
  body: unknown;
  /** Missing: the answer was made for one visitor and may not be shared. */
  kept?: Kept;
}

export interface Change {
  /** Undefined: every site. */
  hosts?: string[];
  paths?: string[];
}

type Store = {
  mget(keys: string[]): Promise<(string | null)[]>;
  set(key: string, value: string, unit: "EX", seconds: number): Promise<unknown>;
};

const PREFIX = "polysite:live:";
const KEEP_SECONDS = 24 * 60 * 60;
// Longer than any answer is kept, so an answer never outlives the version that says it is old.
const VERSION_SECONDS = 2 * KEEP_SECONDS;
// After the CMS failed: how long old answers are shown without trying again. It ends early when the CMS reports in.
const REST_MS = 30_000;
// How long someone waits for a newer answer than the one there is.
const PATIENCE_MS = 1_000;

export class LiveDetails {
  private asking = new Map<string, Promise<LiveAnswer>>();
  private restUntil = 0;

  constructor(private store?: Store) {}

  connect(url: string): void {
    let quiet = false;
    // Never wait for a Redis that isn't there: a visitor's question then goes to the CMS.
    const redis = new Redis(url, { enableOfflineQueue: false, maxRetriesPerRequest: 0, connectTimeout: 2_000, commandTimeout: 500, retryStrategy: (n) => Math.min(n * 200, 5_000) });
    redis.on("error", (err) => {
      if (!quiet) console.error("Redis can't be reached; live details come from the CMS until it can:", err.message);
      quiet = true;
    });
    redis.on("ready", () => {
      quiet = false;
      // Changes may have been missed while it was away, or before this service started.
      void this.changed({});
    });
    this.store = redis;
  }

  private async read(host: string, path: string) {
    const [text, ...versions] = await this.store!.mget([`${host}/${path}`, "v", `v:${host}`, `v:${path}`].map((k) => PREFIX + k));
    const now = versions.join();
    const entry = text ? (JSON.parse(text) as { answer: LiveAnswer; versions: string; until: number }) : null;
    return { answer: entry?.answer, versions: now, fresh: Boolean(entry && entry.versions === now && entry.until > Date.now()) };
  }

  /** `linked`: whether the CMS is known to report changes. Without that nothing kept can be trusted. Null: no answer to be had. */
  async get(host: string, path: string, linked: boolean, ask: () => Promise<LiveAnswer>): Promise<LiveAnswer | null> {
    const held = linked && this.store ? await this.read(host, path).catch(() => null) : null;
    if (held?.answer && (held.fresh || Date.now() < this.restUntil)) return held.answer;

    // Everyone who asks while the CMS is being asked waits for that one answer.
    const key = `${host}/${path}`;
    const running = this.asking.get(key);
    const mine = running ?? ask().then((answer) => this.keep(key, answer, held?.versions));
    if (!running) {
      this.asking.set(key, mine);
      const done = () => void this.asking.delete(key);
      mine.then(done, () => {
        done();
        this.restUntil = Date.now() + REST_MS;
      });
    }
    try {
      const answer = await (held?.answer ? Promise.race([mine, new Promise<LiveAnswer>((r) => setTimeout(r, PATIENCE_MS, held.answer))]) : mine);
      if (!answer.kept) return running ? await ask() : answer;
      return answer;
    } catch {
      // The CMS is down or restarting: show what was known.
      return held?.answer ?? null;
    }
  }

  private async keep(key: string, answer: LiveAnswer, versions?: string): Promise<LiveAnswer> {
    if (answer.kept && versions !== undefined) {
      const entry = JSON.stringify({ answer, versions, until: Date.now() + answer.kept.seconds * 1000 });
      // An address that has nothing is not worth a day of memory.
      await this.store!.set(PREFIX + key, entry, "EX", answer.status === 200 ? KEEP_SECONDS : answer.kept.seconds).catch(() => {});
    }
    return answer;
  }

  async changed({ hosts, paths = [] }: Change): Promise<void> {
    this.restUntil = 0;
    const names = hosts ? [...hosts, ...paths].map((n) => `v:${n}`) : ["v"];
    // A failure needs no retry: every kept answer is dropped when Redis is back (above).
    await Promise.all(names.map((n) => this.store?.set(PREFIX + n, randomUUID(), "EX", VERSION_SECONDS))).catch(() => {});
  }
}

export const liveDetails = new LiveDetails();

// The two things in an answer that must be the visitor's own. The CMS checks them (its forms/spam.ts and forms/altcha.ts, and the
// events plugin's spam.js) and made them until it handed the keys over; the formats must stay the same.

function token(key: Buffer, id: string, now: number): string {
  return `${now}.${createHmac("sha256", key).update(`${id}.${now}`).digest("base64url")}`;
}

const PUZZLE_MAX = 50_000;
function puzzle(key: Buffer, id: string, now: number) {
  const salt = `${randomBytes(12).toString("hex")}?form=${id}&expires=${Math.floor(now / 1000) + 600}`;
  const challenge = createHash("sha256").update(salt + randomInt(0, PUZZLE_MAX + 1)).digest("hex");
  return { algorithm: "SHA-256", challenge, maxnumber: PUZZLE_MAX, salt, signature: createHmac("sha256", key).update(challenge).digest("hex") };
}

/** The answer as one visitor gets it: with a token, and a puzzle if the form asks for one, that nobody else has. */
export function forVisitor(answer: LiveAnswer, path: string, now = Date.now()): unknown {
  const { tokenKey, puzzleKey } = answer.kept ?? {};
  if (!tokenKey || answer.status !== 200) return answer.body;
  const id = path.split("/")[1]!;
  const body = { ...(answer.body as Record<string, unknown>), token: token(Buffer.from(tokenKey, "base64"), id, now) };
  const captcha = body.captcha as { provider?: string } | null | undefined;
  if (puzzleKey && captcha?.provider === "altcha") body.captcha = { ...captcha, challenge: puzzle(Buffer.from(puzzleKey, "base64"), id, now) };
  return body;
}
