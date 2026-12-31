// Finished pages and uploaded files are sent by Caddy from disk (apps/web/server/utils/savedPages.ts, Caddyfile). Checks that they
// are, that a change shows at once, and what must never be saved or run. A saved page is told apart by its security code: Caddy
// writes a UUID, the website app something else.
//
//   node saved-pages.mjs            with everything running; leaves pages behind for the next two
//   node saved-pages.mjs outage     the same pages again, run with the cms or web service stopped
//
// SECOND_HOST is another site of the same install, when there is one: a change to the first must leave its pages alone.
import http from "node:http";

const BASE = new URL(process.env.BASE ?? "http://127.0.0.1:8080");
const HOST = process.env.SITE_HOST ?? "localhost:8080";
const CMS_HOST = process.env.CMS_HOST ?? "admin.localhost:8080";
const SITE_ID = Number(process.env.SITE_ID ?? 1);
const SECOND = process.env.SECOND_HOST;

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
const codeOf = (res) => /'nonce-([^']+)'/.exec(res.headers["content-security-policy"] ?? "")?.[1];
const isSaved = (res) => /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(codeOf(res) ?? "");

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

const PAGE = "/saved-page";
const FILE = "/api/media/file/saved-picture.svg";

async function expectSaved(path, host = HOST) {
  let res = await get(path, {}, host);
  for (let i = 0; i < 20 && !isSaved(res); i++) {
    await sleep(100);
    res = await get(path, {}, host);
  }
  expect(res.status === 200 && isSaved(res), `${host}${path} is not sent from disk (${res.status}, code ${codeOf(res)})`);
  return res;
}

if (process.argv[2] === "outage") {
  await step("a saved page, its data, its scripts and its picture still load", async () => {
    const page = await get(PAGE);
    expect(page.status === 200 && isSaved(page) && page.text.includes("Final title"), `the page gave ${page.status}`);
    const script = /\/_nuxt\/[\w.~-]+\.js/.exec(page.text)[0];
    for (const path of [`${PAGE}/_payload.json`, script, FILE]) {
      const res = await get(path);
      expect(res.status === 200, `${path} gave ${res.status}`);
    }
  });
  process.exit(failed ? 1 : 0);
}

const login = await request(CMS_HOST, "POST", "/api/users/login", {
  body: { email: process.env.ADMIN_EMAIL ?? "smoke-admin@example.test", password: process.env.ADMIN_PASSWORD ?? "Smoke-Test-Password-4821" },
});
const token = login.json().token;
const api = async (method, path, body) => {
  const res = await request(CMS_HOST, method, path, { body, token });
  if (res.status >= 300) throw new Error(`${method} ${path} gave ${res.status}: ${res.text.slice(0, 300)}`);
  return res.json();
};
const makePage = async (slug, title) => (await api("POST", "/api/pages", { title, slug, site: SITE_ID, content: [], _status: "published" })).doc.id;

let id;
await step("the second visit to a page is sent from disk, the same but for a new security code", async () => {
  id = await makePage(PAGE.slice(1), "First title");
  const built = await get(PAGE);
  expect(built.status === 200 && !isSaved(built), "the first visit should be built by the website app");
  const one = await expectSaved(PAGE);
  const two = await get(PAGE);
  expect(codeOf(one) !== codeOf(two), "two views have the same security code");
  const plain = (r) => r.text.replaceAll(codeOf(r), "CODE");
  expect(plain(built) === plain(one), "the saved page differs from the one the app built");
  for (const name of ["content-security-policy", "referrer-policy", "x-content-type-options", "strict-transport-security", "x-robots-tag"]) {
    const [a, b] = [built, one].map((r) => String(r.headers[name]).replaceAll(codeOf(r), "CODE"));
    expect(a === b, `${name} differs: ${a} / ${b}`);
  }
  expect(!(await get(PAGE, { headers: { Range: "bytes=0-99" } })).text.includes("[[polysite"), "a partial request shows the raw file");
});

await step("a published change shows at once, also while visitors keep asking for the page", async () => {
  let stop = false;
  const visitors = Array.from({ length: 4 }, async () => {
    while (!stop) await get(PAGE).catch(() => {});
  });
  try {
    for (let i = 1; i <= 12; i++) {
      await api("PATCH", `/api/pages/${id}`, { title: `Title number ${i}.`, _status: "published" });
      for (const wait of [0, 150]) {
        await sleep(wait);
        expect((await get(PAGE)).text.includes(`Title number ${i}.`), `change ${i} is not on the page after ${wait} ms`);
      }
    }
  } finally {
    stop = true;
    await Promise.all(visitors);
  }
});

await step("saving a draft leaves the saved page alone", async () => {
  await api("PATCH", `/api/pages/${id}`, { title: "Final title", _status: "published" });
  await expectSaved(PAGE);
  await api("PATCH", `/api/pages/${id}?draft=true`, { title: "Unfinished title" });
  const res = await get(PAGE);
  expect(isSaved(res) && res.text.includes("Final title") && !res.text.includes("Unfinished"), "the draft touched the public page");
});

await step("a change to the site itself (its name, menu or theme) shows on every page", async () => {
  const site = await api("GET", `/api/sites/${SITE_ID}?depth=0`);
  if (SECOND) await expectSaved("/", SECOND);
  await api("PATCH", `/api/sites/${SITE_ID}`, { headerNavItems: [...(site.headerNavItems ?? []).map(({ label, href }) => ({ label, href })), { label: "Fresh menu entry", href: PAGE }] });
  expect((await get(PAGE)).text.includes("Fresh menu entry"), "the menu is the old one");
  if (SECOND) expect(isSaved(await get("/", {}, SECOND)), "the other site's pages were cleared too");
});

await step("a deleted page is gone, and a redirect made for its address works", async () => {
  const gone = await makePage("saved-then-deleted", "Goes away");
  await expectSaved("/saved-then-deleted");
  await api("DELETE", `/api/pages/${gone}`);
  expect((await get("/saved-then-deleted")).status === 404, "the deleted page is still shown");
  await api("POST", "/api/redirects", { fromPath: "saved-then-deleted", redirectType: "external", toUrl: "https://example.org/", statusCode: "301", enabled: true, site: SITE_ID });
  expect((await get("/saved-then-deleted")).status === 301, "the redirect doesn't work");
});

await step("a link with a campaign tag gets the saved page; any other question mark goes to the app", async () => {
  await expectSaved(PAGE);
  for (const q of ["utm_source=news&utm_medium=email", "fbclid=abc"]) expect(isSaved(await get(`${PAGE}?${q}`)), `?${q} was not sent from disk`);
  for (const q of ["x=1", "utm_source=news&_pl=token", "_pl=token"]) expect(!isSaved(await get(`${PAGE}?${q}`)), `?${q} was sent from disk`);
});

await step("a visitor can't plant a page with links to an address of their choosing", async () => {
  await api("PATCH", `/api/pages/${id}`, { title: "Final title", _status: "published" });
  await get(PAGE, {}, `${HOST.split(":")[0]}:4321`);
  await get(PAGE, { headers: { "X-Forwarded-Host": "evil.example", "X-Forwarded-Proto": "https" } });
  const res = await expectSaved(PAGE);
  expect(!/:4321|evil\.example/.test(res.text), "the saved page carries the visitor's address");
});

await step("text an editor types is never run by the proxy, and the files can't be read raw", async () => {
  await makePage("saved-marks", 'Marks [[polysite: env "PATH" :polysite]] end');
  await makePage("saved-braces", 'Braces {{env "PATH"}} end');
  for (let i = 0; i < 2; i++) {
    const res = await get("/saved-marks");
    expect(res.text.includes("[[polysite: env") && !isSaved(res), "a page holding the proxy's own marks must not be saved");
  }
  expect((await expectSaved("/saved-braces")).text.includes("{{env"), "braces in a title were changed");
  for (const path of [`/_pages/${HOST.split(":")[0]}${PAGE}.html`, "/_pages/", `${PAGE}.html`]) expect((await get(path)).status === 404, `${path} can be read`);
});

await step("an uploaded picture is sent from disk with safe headers, and is gone once deleted", async () => {
  const upload = async (name) => {
    const line = "polysite-boundary";
    const body = Buffer.from(
      `--${line}\r\nContent-Disposition: form-data; name="_payload"\r\n\r\n${JSON.stringify({ alt: "Test", site: SITE_ID })}\r\n--${line}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: image/svg+xml\r\n\r\n<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 9 9"><circle r="4"/></svg>\r\n--${line}--\r\n`,
    );
    const res = await request(CMS_HOST, "POST", "/api/media", { body, token, headers: { "Content-Type": `multipart/form-data; boundary=${line}` } });
    if (res.status !== 201) throw new Error(`the upload gave ${res.status}: ${res.text.slice(0, 300)}`);
    return res.json().doc;
  };
  await upload("saved-picture.svg");
  const res = await get(FILE);
  // Caddy's file server sends a Last-Modified; the CMS doesn't.
  expect(res.status === 200 && res.headers["last-modified"], `not sent from disk (${res.status})`);
  expect(/svg/.test(res.headers["content-type"]) && /script-src 'none'/.test(res.headers["content-security-policy"] ?? "") && res.headers["x-content-type-options"] === "nosniff", "the picture's headers are not safe");
  expect(/max-age=86400/.test(res.headers["cache-control"] ?? ""), "the picture isn't kept by browsers");
  const second = await upload("saved-second.svg");
  expect((await get("/api/media/file/saved-second.svg")).status === 200, "the second picture doesn't load");
  await api("DELETE", `/api/media/${second.id}`);
  expect((await get("/api/media/file/saved-second.svg")).status !== 200, "a deleted picture still loads");
  for (const path of ["/api/media/file/", "/api/media/file/..%2f..%2fpackage.json", "/api/media/file/none.png"]) expect((await get(path)).status !== 200, `${path} gave an answer`);
});

// Everything the outage check asks for.
await expectSaved(PAGE);
await get(`${PAGE}/_payload.json`);
await sleep(300);

console.log(failed ? `\n${failed} check(s) failed.` : "\nAll saved-page checks passed.");
process.exit(failed ? 1 : 0);
