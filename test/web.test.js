const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const { createWebServer, proxyView, passwordMatches, sessionToken } = require("../src/web");
const { redactText } = require("../src/camoufox");

const PASSWORD = "gate-password";
const PROXY_SECRET = "px-secret-99";

function request(port, method, pathname, { cookie, json } = {}) {
  return new Promise((resolve, reject) => {
    const body = json ? JSON.stringify(json) : null;
    const req = http.request({
      hostname: "127.0.0.1",
      port,
      path: pathname,
      method,
      headers: {
        ...(cookie ? { Cookie: cookie } : {}),
        ...(json ? { "Content-Type": "application/json", Accept: "application/json" } : {}),
        ...(body ? { "Content-Length": Buffer.byteLength(body) } : {})
      }
    }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => {
        resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) });
      });
    });
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

function cookieFrom(response) {
  const raw = response.headers["set-cookie"];
  const line = Array.isArray(raw) ? raw[0] : raw;
  return String(line || "").split(";")[0];
}

test("a proxy hint keeps the host and drops the password", () => {
  const view = proxyView(`socks5://user:${PROXY_SECRET}@127.0.0.1:1080`);
  assert.equal(view.proxySet, true);
  assert.equal(view.proxyHint, "socks5://127.0.0.1:1080");
  assert.equal(view.proxyHint.includes(PROXY_SECRET), false);
  assert.equal(proxyView("").proxySet, false);
  assert.equal(passwordMatches("nope", PASSWORD), false);
  assert.equal(passwordMatches(PASSWORD, PASSWORD), true);
  assert.equal(sessionToken(PASSWORD).includes(PASSWORD), false);
  const leaked = `launch failed socks5://user:${PROXY_SECRET}@10.0.0.1:1080`;
  const clean = redactText(leaked, `socks5://user:${PROXY_SECRET}@10.0.0.1:1080`);
  assert.equal(clean.includes(PROXY_SECRET), false);
  assert.equal(clean, "launch failed socks5://10.0.0.1:1080");
});

test("the web server asks for a password, hides the proxy secret, and streams a search", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lf-web-"));
  const file = path.join(dir, "lead-finder.json");
  fs.writeFileSync(file, JSON.stringify({
    proxy: `socks5://user:${PROXY_SECRET}@127.0.0.1:1080`,
    lastCountry: "Thailand",
    leads: [{
      username: "Ada",
      country: "Thailand",
      profileUrl: "https://www.myfxbook.com/members/Ada",
      joined: "2020",
      experience: "1-3 years"
    }]
  }));
  const app = createWebServer({
    password: PASSWORD,
    dataFile: file,
    profileDir: path.join(dir, "profile"),
    camoufoxCommand: {
      command: process.execPath,
      args: [path.join(__dirname, "fixtures", "fake-sidecar.js")]
    }
  });
  await new Promise((resolve) => app.server.listen(0, "127.0.0.1", resolve));
  const { port } = app.server.address();
  let stream;
  try {
    const locked = await request(port, "GET", "/");
    assert.equal(locked.status, 200);
    assert.match(locked.body.toString("utf8"), /Пароль/);
    assert.equal(locked.body.includes("Ada"), false);

    const denied = await request(port, "GET", "/api/bootstrap");
    assert.equal(denied.status, 401);

    const wrong = await request(port, "POST", "/login", { json: { password: "nope" } });
    assert.equal(wrong.status, 401);
    assert.equal(JSON.stringify(wrong.headers).includes(PROXY_SECRET), false);

    const login = await request(port, "POST", "/login", { json: { password: PASSWORD } });
    assert.equal(login.status, 200);
    const cookie = cookieFrom(login);
    assert.match(cookie, /^lf=/);

    const home = await request(port, "GET", "/", { cookie });
    assert.match(home.body.toString("utf8"), /Click to start search/);
    assert.match(home.body.toString("utf8"), /web-shim\.js/);

    const boot = await request(port, "GET", "/api/bootstrap", { cookie });
    const data = JSON.parse(boot.body.toString("utf8"));
    assert.equal(data.web, true);
    assert.equal(data.proxySet, true);
    assert.equal(data.proxyHint, "socks5://127.0.0.1:1080");
    assert.equal(JSON.stringify(data).includes(PROXY_SECRET), false);
    assert.equal(data.leads[0].username, "Ada");

    const events = [];
    stream = http.get({ hostname: "127.0.0.1", port, path: "/api/events", headers: { Cookie: cookie } });
    const seen = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("no running status")), 8000);
      stream.on("response", (res) => {
        let buf = "";
        res.on("data", (chunk) => {
          buf += chunk.toString("utf8");
          if (buf.includes(PROXY_SECRET)) {
            clearTimeout(timer);
            reject(new Error("proxy secret leaked on the event stream"));
          }
          if (/"running":true/.test(buf) || /"phase":"running"/.test(buf) || /"phase":"starting"/.test(buf)) {
            events.push(buf);
            clearTimeout(timer);
            resolve();
          }
        });
      });
      stream.on("error", reject);
    });

    const started = await request(port, "POST", "/api/start", {
      cookie,
      json: { siteId: "myfxbook", country: "Thailand", proxy: "", minExperience: "" }
    });
    assert.equal(started.status, 200);
    assert.equal(started.body.includes(PROXY_SECRET), false);
    await seen;
    const stopped = await request(port, "POST", "/api/stop", { cookie, json: {} });
    assert.equal(stopped.status, 200);
    const saved = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.equal(saved.proxy.includes(PROXY_SECRET), true);

    const sheet = await request(port, "GET", "/api/export.xlsx?country=Thailand", { cookie });
    assert.equal(sheet.status, 200);
    assert.match(String(sheet.headers["content-disposition"]), /lead-finder-Thailand-/);
    assert.equal(sheet.body.subarray(0, 2).toString(), "PK");
    assert.equal(sheet.body.includes(PROXY_SECRET), false);
  } finally {
    if (stream) stream.destroy();
    await app.close();
    http.globalAgent.destroy();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a web search reloads a Cloudflare challenge through Camoufox", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lf-web-cf-"));
  const app = createWebServer({
    password: PASSWORD,
    dataFile: path.join(dir, "lead-finder.json"),
    profileDir: path.join(dir, "profile"),
    camoufoxCommand: {
      command: process.execPath,
      args: [path.join(__dirname, "fixtures", "fake-sidecar.js"), "--always-challenge"]
    }
  });
  await new Promise((resolve) => app.server.listen(0, "127.0.0.1", resolve));
  const { port } = app.server.address();
  let stream;
  try {
    const login = await request(port, "POST", "/login", { json: { password: PASSWORD } });
    const cookie = cookieFrom(login);
    stream = http.get({ hostname: "127.0.0.1", port, path: "/api/events", headers: { Cookie: cookie } });
    const seen = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("no challenge reload")), 8000);
      stream.on("response", (res) => {
        let buf = "";
        res.on("data", (chunk) => {
          buf += chunk.toString("utf8");
          if (buf.includes("Electron")) {
            clearTimeout(timer);
            reject(new Error("web mode tried to open Electron"));
          }
          if (buf.includes("Cloudflare: обновляю страницу")) {
            clearTimeout(timer);
            resolve();
          }
        });
      });
      stream.on("error", reject);
    });
    const started = await request(port, "POST", "/api/start", {
      cookie,
      json: { siteId: "myfxbook", country: "Thailand", proxy: "", minExperience: "" }
    });
    assert.equal(started.status, 200);
    await seen;
    const stopped = await request(port, "POST", "/api/stop", { cookie, json: {} });
    assert.equal(stopped.status, 200);
  } finally {
    if (stream) stream.destroy();
    await app.close();
    http.globalAgent.destroy();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a camoufox launch that never becomes ready is an error, without the proxy password", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lf-web-hang-"));
  const file = path.join(dir, "lead-finder.json");
  fs.writeFileSync(file, JSON.stringify({
    proxy: `socks5://user:${PROXY_SECRET}@10.0.0.1:1080`,
    lastCountry: "Thailand"
  }));
  const lines = [];
  const log = console.log;
  console.log = (...args) => {
    lines.push(args.join(" "));
    log(...args);
  };
  const app = createWebServer({
    password: PASSWORD,
    dataFile: file,
    profileDir: path.join(dir, "profile"),
    readyTimeoutMs: 400,
    camoufoxCommand: {
      command: process.execPath,
      args: [path.join(__dirname, "fixtures", "fake-sidecar.js"), "--never-ready"]
    }
  });
  await new Promise((resolve) => app.server.listen(0, "127.0.0.1", resolve));
  const { port } = app.server.address();
  let stream;
  try {
    const login = await request(port, "POST", "/login", { json: { password: PASSWORD } });
    const cookie = cookieFrom(login);
    stream = http.get({ hostname: "127.0.0.1", port, path: "/api/events", headers: { Cookie: cookie } });
    const seen = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("no launch error")), 4000);
      stream.on("response", (res) => {
        let buf = "";
        res.on("data", (chunk) => {
          buf += chunk.toString("utf8");
          if (buf.includes(PROXY_SECRET)) {
            clearTimeout(timer);
            reject(new Error("proxy secret leaked on the event stream"));
          }
          if (buf.includes("Camoufox не ответил")) {
            clearTimeout(timer);
            resolve();
          }
        });
      });
      stream.on("error", reject);
    });
    const started = await request(port, "POST", "/api/start", {
      cookie,
      json: { siteId: "myfxbook", country: "Thailand", proxy: "", minExperience: "" }
    });
    assert.equal(started.status, 200);
    assert.equal(started.body.includes(PROXY_SECRET), false);
    await seen;
    const saved = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.equal(saved.proxy.includes(PROXY_SECRET), true);
    assert.equal(lines.some((line) => line.includes(PROXY_SECRET)), false);
    assert.ok(lines.some((line) => line.includes("proxy=socks5://10.0.0.1:1080")));
    assert.ok(lines.some((line) => line.includes("camoufox: launch failed socks5://10.0.0.1:1080")));
  } finally {
    console.log = log;
    if (stream) stream.destroy();
    await app.close();
    http.globalAgent.destroy();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
