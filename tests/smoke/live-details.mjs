// A form's fields and a petition's count come from the website, which keeps them in Redis (apps/web/server/utils/liveDetails.ts), so
// looking at a form never reaches the CMS. Checks that they are right, that each visitor gets a token and a puzzle of their own, that
// a signature and an edited form show at once, and that another site or an outsider gets nothing.
//
//   node live-details.mjs           with everything running; leaves a petition behind for the next one
//   node live-details.mjs outage    the same petition again, run with the cms stopped
import { createHash } from "node:crypto";
import http from "node:http";

const BASE = new URL(process.env.BASE ?? "http://127.0.0.1:8080");
const WEB = process.env.WEB ?? "http://web:3000";
const HOST = process.env.SITE_HOST ?? "localhost:8080";
const CMS_HOST = process.env.CMS_HOST ?? "admin.localhost:8080";
const SITE_ID = Number(process.env.SITE_ID ?? 1);

function request(host, method, path, { body, token, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined || Buffer.isBuffer(body) ? body : JSON.stringify(body);
    const req = http.request(
      {
        hostname: BASE.hostname,
        port: BASE.port,
        method,
        path,
        headers: {
          Host: host,
          Accept: "text/html,application/json",
          ...(payload ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) } : {}),
          ...(token ? { Authorization: `JWT ${token}` } : {}),
          ...headers,
        },
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          resolve({ status: res.statusCode, headers: res.headers, text, json: () => JSON.parse(text) });
        });
      },
    );
    req.setTimeout(20_000, () => req.destroy(new Error(`timeout: ${method} ${host}${path}`)));
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}
const get = (path, opts, host = HOST) => request(host, "GET", path, opts);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let failed = 0;
async function step(name, fn) {
  try {
    await fn();
    console.log(`  ok   ${name}`);
  } catch (err) {
    failed++;
    console.log(`  FAIL ${name}\n       ${err.message}`);
  }
}
function expect(cond, message) {
  if (!cond) throw new Error(message);
}

// The petition with the highest number is the one the first run left. All at once: each miss waits for the cms that isn't there.
async function newest() {
  const ids = Array.from({ length: 40 }, (_, i) => 40 - i);
  const found = await Promise.all(ids.map(async (id) => get(`/_live/form-intake/${id}`).then((r) => r.status === 200 && r.json().title === "Live petition")));
  const at = found.indexOf(true);
  if (at < 0) throw new Error("no live petition found");
  return ids[at];
}

if (process.argv[2] === "outage") {
  await step("the form and its count still show, with a fresh token", async () => {
    const id = await newest();
    const one = (await get(`/_live/form-intake/${id}`)).json();
    await sleep(5);
    const two = (await get(`/_live/form-intake/${id}`)).json();
    expect(one.fields.length === 2 && one.token !== two.token, "the form is not complete");
    const count = await get(`/_live/form-intake/${id}/count`);
    expect(count.status === 200 && count.json().count === 101, `the count gave ${count.status} ${count.text.slice(0, 100)}`);
  });
  process.exit(failed ? 1 : 0);
}

const login = await request(CMS_HOST, "POST", "/api/users/login", { body: { email: process.env.ADMIN_EMAIL ?? "smoke-admin@example.test", password: process.env.ADMIN_PASSWORD ?? "Smoke-Test-Password-4821" } });
const token = login.json().token;
const cms = (method, path, body) => request(CMS_HOST, method, path, { body, token });
const live = async (path, host = HOST) => get(`/_live/${path}`, {}, host);

const text = (value) => ({ root: { type: "root", children: [{ type: "paragraph", children: [{ type: "text", text: value, version: 1 }], version: 1 }], direction: "ltr", format: "", indent: 0, version: 1 } });
const made = await cms("POST", "/api/forms", {
  title: "Live petition",
  site: SITE_ID,
  fields: [{ blockType: "text", name: "name", label: "Name", required: true }, { blockType: "email", name: "email", label: "Email", required: true }],
  confirmationType: "message",
  confirmationMessage: text("Thanks"),
  petition: { dedupe: "email", showCount: true, countOffset: 100, goal: 500 },
  protection: { captcha: "altcha" },
});
if (made.status !== 201) throw new Error(`creating the petition gave ${made.status}: ${made.text.slice(0, 300)}`);
const FORM = `form-intake/${made.json().doc.id}`;

function solve({ salt, challenge, maxnumber, algorithm, signature }) {
  for (let number = 0; number <= maxnumber; number++)
    if (createHash("sha256").update(salt + number).digest("hex") === challenge) return Buffer.from(JSON.stringify({ algorithm, challenge, number, salt, signature })).toString("base64");
  throw new Error("the puzzle has no answer");
}

let first;
await step("each visitor gets the form with a token and a puzzle of their own", async () => {
  first = (await live(FORM)).json();
  await sleep(5);
  const second = (await live(FORM)).json();
  expect(first.title === "Live petition" && first.fields.length === 2 && first.signatures?.goal === 500, "the form is not complete");
  expect(first.token !== second.token && first.captcha.challenge.challenge !== second.captcha.challenge.challenge, "two visitors got the same token or puzzle");
});

await step("a signature with them is accepted, a used puzzle and a changed token are not, and the count shows it at once", async () => {
  expect((await live(`${FORM}/count`)).json().count === 100, "the count did not start at 100");
  await sleep(1700);
  const sign = (email, tokenGiven, captcha) => request(HOST, "POST", `/api/${FORM}`, { body: { data: { name: "A Signer", email }, token: tokenGiven, captcha, consent: true } });
  const captcha = solve(first.captcha.challenge);
  const changed = await sign("a@example.test", first.token.replace(/.$/, (c) => (c === "A" ? "B" : "A")), captcha);
  expect(changed.status === 400, `a changed token gave ${changed.status}`);
  const signed = await sign("a@example.test", first.token, captcha);
  expect(signed.status === 200, `signing gave ${signed.status}: ${signed.text.slice(0, 200)}`);
  const again = await sign("b@example.test", first.token, captcha);
  expect(again.status >= 400, "one solved puzzle worked twice");
  await sleep(1300);
  const count = (await live(`${FORM}/count`)).json().count;
  expect(count === 101, `the count shows ${count}, not 101`);
});

await step("an edited form shows at once", async () => {
  const id = made.json().doc.id;
  await cms("PATCH", `/api/forms/${id}`, { submitButtonLabel: "Sign now" });
  expect((await live(FORM)).json().submitButtonLabel === "Sign now", "the old form is still shown");
});

await step("a crowd is answered without errors", async () => {
  const all = await Promise.all(Array.from({ length: 200 }, () => live(`${FORM}/count`)));
  expect(all.every((r) => r.status === 200 && r.json().count === 101), "not everyone got the count");
});

await step("nothing else can be read this way, and the keys stay inside", async () => {
  for (const path of ["users/1", "pages/1", "form-submissions/1", `${FORM}/other`, "form-intake/999999", "form-intake/1%2f..%2f..%2fusers"]) {
    const res = await live(path);
    expect(res.status === 404, `/_live/${path} gave ${res.status}`);
  }
  // Asked past the proxy, which answers an address it doesn't serve with an empty 200 and would hide a leak here.
  const from = async (host) => (await fetch(`${WEB}/_live/${FORM}`, { headers: { "X-Forwarded-Host": host } })).status;
  expect((await from(HOST)) === 200 && (await from("unknown.localhost")) === 404, "another address can read this site's form");
  for (const headers of [{}, { "x-polysite-live": "changeme" }]) {
    const direct = await get(`/api/${FORM}`, { headers });
    expect(direct.status === 200 && !/tokenKey|puzzleKey/.test(direct.text + JSON.stringify(direct.headers)), "a key can be read from outside");
  }
  const seen = await get(`/_live/${FORM}`, { headers: { "x-polysite-live": "changeme" } });
  expect(!/tokenKey|puzzleKey/.test(seen.text + JSON.stringify(seen.headers)), "a key can be read through the website");
});

console.log(failed ? `\n${failed} check(s) failed.` : "\nAll live-detail checks passed.");
process.exit(failed ? 1 : 0);
