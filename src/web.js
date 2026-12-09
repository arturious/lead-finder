const crypto = require("crypto");
const fs = require("fs");
const http = require("http");
const path = require("path");
const { URL } = require("url");
const { COUNTRIES } = require("./countries");
const { listSources } = require("./sources");
const { createStore } = require("./store");
const { createEngine } = require("./engine");
const { leadsToXlsx } = require("./export");
const { checkExitIp } = require("./proxy");

const ROOT = path.join(__dirname, "renderer");
const FILES = {
  "/styles.css": { file: "styles.css", type: "text/css; charset=utf-8" },
  "/renderer.js": { file: "renderer.js", type: "text/javascript; charset=utf-8" },
  "/ripple-engine.js": { file: "ripple-engine.js", type: "text/javascript; charset=utf-8" },
  "/web-shim.js": { file: "web-shim.js", type: "text/javascript; charset=utf-8" }
};

function sessionToken(password) {
  return crypto.createHmac("sha256", String(password)).update("lead-finder-v1").digest("base64url");
}

function passwordMatches(got, expected) {
  const a = Buffer.from(String(got));
  const b = Buffer.from(String(expected));
  if (a.length !== b.length) {
    crypto.timingSafeEqual(b, b);
    return false;
  }
  return crypto.timingSafeEqual(a, b);
}

function readCookie(header, name) {
  for (const part of String(header || "").split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() === name) return decodeURIComponent(part.slice(eq + 1).trim());
  }
  return "";
}

function authorized(cookieHeader, password) {
  const got = readCookie(cookieHeader, "lf");
  const want = sessionToken(password);
  return passwordMatches(got, want);
}

function proxyView(value) {
  const text = String(value || "").trim();
  if (!text) return { proxySet: false, proxyHint: "" };
  try {
    const url = new URL(text);
    if (!url.hostname) return { proxySet: true, proxyHint: "прокси задан" };
    return { proxySet: true, proxyHint: `${url.protocol}//${url.host}` };
  } catch {
    return { proxySet: true, proxyHint: "прокси задан" };
  }
}

function publicError(error, secret) {
  let message = error && error.message ? error.message : "Ошибка";
  if (secret && message.includes(secret)) message = "Прокси недоступен";
  return message;
}

function loginPage(failed) {
  const note = failed ? `<p class="note error">Неверный пароль</p>` : "";
  return `<!DOCTYPE html>
<html lang="ru">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Lead Finder</title>
  <link rel="stylesheet" href="/styles.css" />
</head>
<body>
  <main class="login-wrap">
    <form class="login-card" method="post" action="/login">
      <h1>Lead Finder</h1>
      <label class="field">
        <span>Пароль</span>
        <input type="password" name="password" autocomplete="current-password" autofocus required />
      </label>
      ${note}
      <button type="submit">Войти</button>
    </form>
  </main>
</body>
</html>`;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > 65536) {
        reject(Object.assign(new Error("too large"), { code: "LIMIT" }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function parseBody(req, raw) {
  const type = String(req.headers["content-type"] || "");
  if (type.includes("application/json")) {
    if (!raw) return {};
    return JSON.parse(raw);
  }
  return Object.fromEntries(new URLSearchParams(raw).entries());
}

function send(res, status, body, headers) {
  const payload = Buffer.isBuffer(body) ? body : Buffer.from(body);
  res.writeHead(status, { "Content-Length": payload.length, ...headers });
  res.end(payload);
}

function sendJson(res, status, data, extra) {
  send(res, status, JSON.stringify(data), { "Content-Type": "application/json; charset=utf-8", ...extra });
}

function cookieHeader(password, secure) {
  const flag = secure ? "; Secure" : "";
  return `lf=${sessionToken(password)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=2592000${flag}`;
}

function createWebServer({ password, dataFile, profileDir, camoufoxCommand, secureCookie = false, readyTimeoutMs }) {
  if (!password) throw new Error("LF_PASSWORD is required");
  const store = createStore(dataFile);
  store.data.httpEngine = "camoufox";
  const clients = new Set();

  function emit(channel, payload) {
    const frame = `event: ${channel}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const client of clients) client.write(frame);
  }

  const engine = createEngine({
    store,
    profileDir,
    emit,
    camoufoxCommand,
    allowWindow: false,
    readyTimeoutMs
  });

  function requireAuth(req, res) {
    if (authorized(req.headers.cookie, password)) return true;
    sendJson(res, 401, { ok: false, error: "Нужен пароль" });
    return false;
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || "/", "http://127.0.0.1");
      if (req.method === "GET" && FILES[url.pathname]) {
        const item = FILES[url.pathname];
        send(res, 200, fs.readFileSync(path.join(ROOT, item.file)), { "Content-Type": item.type });
        return;
      }
      if (req.method === "POST" && url.pathname === "/login") {
        const body = parseBody(req, await readBody(req));
        const json = String(req.headers.accept || "").includes("application/json")
          || String(req.headers["content-type"] || "").includes("application/json");
        if (!passwordMatches(body.password || "", password)) {
          if (json) sendJson(res, 401, { ok: false, error: "Неверный пароль" });
          else send(res, 401, loginPage(true), { "Content-Type": "text/html; charset=utf-8" });
          return;
        }
        const cookie = cookieHeader(password, secureCookie);
        if (json) sendJson(res, 200, { ok: true }, { "Set-Cookie": cookie });
        else send(res, 302, "", { Location: "/", "Set-Cookie": cookie });
        return;
      }
      if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
        if (!authorized(req.headers.cookie, password)) {
          send(res, 200, loginPage(false), { "Content-Type": "text/html; charset=utf-8" });
          return;
        }
        send(res, 200, fs.readFileSync(path.join(ROOT, "index.html")), { "Content-Type": "text/html; charset=utf-8" });
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/events") {
        if (!requireAuth(req, res)) return;
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache",
          Connection: "keep-alive"
        });
        res.write(`event: status\ndata: ${JSON.stringify(engine.snapshot())}\n\n`);
        clients.add(res);
        const beat = setInterval(() => res.write(": ping\n\n"), 25000);
        if (beat.unref) beat.unref();
        req.on("close", () => {
          clearInterval(beat);
          clients.delete(res);
        });
        return;
      }
      if (!url.pathname.startsWith("/api/")) {
        send(res, 404, "Not found", { "Content-Type": "text/plain; charset=utf-8" });
        return;
      }
      if (!requireAuth(req, res)) return;

      if (req.method === "GET" && url.pathname === "/api/bootstrap") {
        const view = proxyView(store.data.proxy);
        sendJson(res, 200, {
          web: true,
          sources: listSources(),
          countries: COUNTRIES,
          lastCountry: store.data.lastCountry || "",
          lastSite: store.data.lastSite || "myfxbook",
          minExperience: store.data.minExperience || "",
          leads: store.leadsFor(store.data.lastCountry || ""),
          status: engine.snapshot(),
          proxySet: view.proxySet,
          proxyHint: view.proxyHint,
          version: ""
        });
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/export.xlsx") {
        const country = url.searchParams.get("country") || store.data.lastCountry || "";
        const leads = store.leadsFor(country);
        if (!leads.length) {
          sendJson(res, 400, { ok: false, error: "Список лидов пуст" });
          return;
        }
        const safe = String(country).replace(/[^A-Za-z0-9_-]+/g, "_").slice(0, 40) || "leads";
        const stamp = new Date().toISOString().slice(0, 10);
        send(res, 200, leadsToXlsx(leads), {
          "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
          "Content-Disposition": `attachment; filename="lead-finder-${safe}-${stamp}.xlsx"`
        });
        return;
      }

      const body = ["POST"].includes(req.method) ? parseBody(req, await readBody(req)) : {};
      if (req.method === "POST" && url.pathname === "/api/leads") {
        if (body.country) store.setLast(store.data.lastSite || "myfxbook", body.country);
        sendJson(res, 200, store.leadsFor(body.country));
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/start") {
        if (body.proxy && String(body.proxy).trim()) await engine.useProxy(body.proxy);
        if (Object.prototype.hasOwnProperty.call(body, "minExperience")) store.setMinExperience(body.minExperience);
        const run = engine.start({ siteId: body.siteId, country: body.country });
        const immediate = await Promise.race([
          run.then((snap) => ({ done: true, snap }), (error) => ({ error })),
          new Promise((resolve) => setImmediate(resolve))
        ]);
        if (immediate && immediate.error) {
          sendJson(res, 400, { ok: false, error: publicError(immediate.error, store.data.proxy) });
          return;
        }
        if (!immediate || !immediate.done) {
          run.catch((error) => {
            const message = publicError(error, store.data.proxy);
            if (message && message !== "stopped") console.error(`[lead-finder] ${message}`);
          });
        }
        sendJson(res, 200, engine.snapshot());
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/stop") {
        engine.stop();
        sendJson(res, 200, engine.snapshot());
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/proxy") {
        await engine.useProxy(body.value);
        sendJson(res, 200, proxyView(store.data.proxy));
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/proxy/check") {
        const typed = String(body.value || "").trim();
        const raw = typed || String(store.data.proxy || "").trim();
        if (!raw) {
          sendJson(res, 200, { ok: false, message: "Укажите прокси" });
          return;
        }
        if (typed) await engine.useProxy(typed);
        try {
          const ip = await checkExitIp(raw);
          sendJson(res, 200, { ok: true, message: `Прокси работает. Внешний IP: ${ip}` });
        } catch (error) {
          sendJson(res, 200, { ok: false, message: publicError(error, raw) });
        }
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/experience") {
        store.setMinExperience(body.value);
        sendJson(res, 200, { minExperience: store.data.minExperience || "" });
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/reset-memory") {
        if (!body.confirm) {
          sendJson(res, 400, { ok: false, error: "Нужно подтверждение" });
          return;
        }
        if (engine.snapshot().running) {
          sendJson(res, 200, { ok: false, busy: true });
          return;
        }
        store.clearMemory();
        sendJson(res, 200, { ok: true });
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/clear-leads") {
        if (!body.confirm) {
          sendJson(res, 400, { ok: false, error: "Нужно подтверждение" });
          return;
        }
        if (engine.snapshot().running) {
          sendJson(res, 200, { ok: false, busy: true });
          return;
        }
        store.clearFound();
        emit("leads", []);
        sendJson(res, 200, { ok: true });
        return;
      }
      sendJson(res, 404, { ok: false, error: "Не найдено" });
    } catch (error) {
      if (error && error.code === "LIMIT") return;
      if (!res.headersSent) sendJson(res, 400, { ok: false, error: publicError(error, store.data.proxy) });
    }
  });

  function close() {
    for (const client of clients) client.end();
    clients.clear();
    server.unref();
    if (typeof server.closeAllConnections === "function") server.closeAllConnections();
    return engine.shutdown().finally(() => new Promise((resolve) => {
      server.close(() => resolve());
    }));
  }

  return { server, close, store };
}

function main() {
  const password = process.env.LF_PASSWORD || "";
  if (!password) {
    console.error("Задайте LF_PASSWORD.");
    process.exit(1);
  }
  const dataDir = process.env.LF_DATA || path.join(process.cwd(), "data");
  fs.mkdirSync(dataDir, { recursive: true });
  const { server, close } = createWebServer({
    password,
    dataFile: path.join(dataDir, "lead-finder.json"),
    profileDir: path.join(dataDir, "camoufox-profile"),
    secureCookie: process.env.LF_COOKIE_SECURE === "1"
  });
  const port = Number(process.env.PORT) || 8080;
  server.listen(port, "0.0.0.0", () => {
    console.log(`[lead-finder] web http://0.0.0.0:${port}`);
  });
  function shutdown() {
    close().finally(() => process.exit(0));
  }
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

module.exports = {
  createWebServer,
  sessionToken,
  passwordMatches,
  authorized,
  proxyView,
  readCookie
};

if (require.main === module) main();
