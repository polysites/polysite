// Every script and style a page asks for must be served (through the proxy, which reads them from the shared volume).
import http from "node:http";

const base = new URL(process.env.BASE ?? "http://caddy:8080");
const host = process.env.SITE_HOST ?? "localhost:8080";
const get = (path) =>
  new Promise((resolve, reject) => {
    const req = http.get({ host: base.hostname, port: base.port, path, headers: { Host: host }, timeout: 10_000 }, (res) => {
      let body = "";
      res.on("data", (d) => (body += d));
      res.on("end", () => resolve({ status: res.statusCode, body }));
      res.on("error", reject);
      res.on("aborted", () => reject(new Error("the answer was cut off")));
    });
    req.on("timeout", () => req.destroy(new Error("no answer")));
    req.on("error", reject);
  });

const page = await get("/");
const files = [...new Set([...page.body.matchAll(/\/_nuxt\/[\w.~-]+\.(?:js|css)/g)].map((m) => m[0]))];
const bad = [];
for (const file of files) {
  const status = await get(file).then((r) => r.status, (err) => err.message);
  if (status !== 200) bad.push(`${file}: ${status}`);
}
if (!files.length || bad.length) {
  console.error(`FAIL ${bad.length} of ${files.length} scripts and styles are missing\n${bad.slice(0, 5).join("\n")}`);
  process.exit(1);
}
console.log(`ok   all ${files.length} scripts and styles of the page are served`);
