const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const os = require("os");
const { spawnSync } = require("child_process");
const {
  normalizeHttpEngine,
  engineMode,
  fallbackEngine,
  camoufoxSlots,
  parseSidecarLine,
  toFetchResult,
  locateCamoufox,
  createCamoufoxClient
} = require("../src/camoufox");

test("camoufox is the default engine and window and impit stay selectable", () => {
  assert.equal(normalizeHttpEngine(undefined), "camoufox");
  assert.equal(normalizeHttpEngine("other"), "camoufox");
  assert.equal(normalizeHttpEngine("camoufox"), "camoufox");
  assert.equal(normalizeHttpEngine("window"), "window");
  assert.equal(normalizeHttpEngine("impit"), "impit");
  assert.equal(engineMode("camoufox"), "camoufox");
  assert.equal(engineMode("window"), "window");
  assert.equal(engineMode("impit"), "http");
  assert.equal(fallbackEngine("camoufox", "no python"), "window");
  assert.equal(fallbackEngine("camoufox", ""), "camoufox");
  assert.equal(fallbackEngine("impit", "no python"), "impit");
});

test("a missing venv tells you to run the setup script", () => {
  const found = locateCamoufox(path.join(os.tmpdir(), "lead-finder-no-venv"));
  assert.match(found.error, /npm run setup:camoufox/);
});

test("sidecar lines become the same fetch result the engine already uses", () => {
  assert.equal(parseSidecarLine("  "), null);
  assert.deepEqual(parseSidecarLine('{"ready":true}'), { type: "ready", ready: true, error: "" });
  assert.equal(parseSidecarLine('{"ready":false,"error":"no module"}').error, "no module");
  const page = parseSidecarLine('{"id":2,"status":200,"html":"<html>a</html>","finalUrl":"https://x","ms":700,"challenge":false}');
  assert.equal(page.type, "response");
  assert.equal(page.ms, 700);
  assert.deepEqual(toFetchResult(page), { status: 200, text: "<html>a</html>", retryAfter: "", ms: 700 });
  const challenge = toFetchResult(parseSidecarLine('{"id":1,"status":403,"html":"Just a moment","ms":1200,"challenge":true}'));
  assert.equal(challenge.challenge, true);
  assert.equal(challenge.blocked, undefined);
  const limited = toFetchResult(parseSidecarLine('{"id":3,"status":429,"html":"slow","ms":10,"challenge":false}'));
  assert.equal(limited.blocked, true);
  const broken = toFetchResult(parseSidecarLine('{"id":4,"status":0,"html":"","ms":5,"error":"timeout"}'));
  assert.equal(broken.timeout, true);
});

test("camoufox stays at two fetches even when the pace opens a third slot", () => {
  assert.equal(camoufoxSlots(1), 1);
  assert.equal(camoufoxSlots(2), 2);
  assert.equal(camoufoxSlots(3), 2);
  assert.equal(camoufoxSlots(0), 1);
});

test("camoufox reuses two pages, polls challenges cheaply, and recycles on size or memory", () => {
  const py = spawnSync("python3", ["-c", `
import sys
sys.path.insert(0, sys.argv[1])
import camoufox_server as s
assert s.MAX_PAGES == 2
assert s.RECYCLE_PAGES == 300
limit = s.RSS_LIMIT_BYTES
assert s.needs_recycle(299, 0) is False
assert s.needs_recycle(300, 0, True) is True
assert s.needs_recycle(0, limit + 1) is False
assert s.needs_recycle(1, limit) is False
assert s.needs_recycle(1, limit + 1) is False
assert s.needs_recycle(25, limit + 1) is True
assert s.needs_recycle(25, limit + 1, False, limit + 1) is False
growth = 512 * 1024 * 1024
assert s.needs_recycle(25, limit + growth + 2, False, limit + 1) is True
assert s.needs_recycle(1, limit + 1, True) is False
assert s.probe_waiting({"title": "Just a moment...", "challenge": False, "chars": 10}) is True
assert s.probe_waiting({"title": "Attention Required! | Cloudflare", "challenge": False, "chars": 0}) is True
assert s.probe_waiting({"title": "", "challenge": True, "chars": 5}) is True
assert s.probe_waiting({"title": "", "challenge": False, "chars": 0}) is True
assert s.probe_waiting({"title": "Forex Contests", "challenge": False, "chars": 200}) is False
assert s.probe_waiting({"title": "Forex Contests", "challenge": True, "chars": 200}) is False
assert s.probe_waiting({"title": "Forex Contests", "challenge": False, "chars": 200}, "challenge") is False
assert s.probe_waiting({"title": "", "challenge": False, "chars": 5}, "challenge") is True
assert s.CHALLENGE_POLL_MS == 1000
assert s.FIREFOX_PREFS["layout.frame_rate"] == 10
assert s.FIREFOX_PREFS["general.smoothScroll"] is False
assert s.FIREFOX_PREFS["image.animation_mode"] == "none"
assert s.FIREFOX_PREFS["media.autoplay.default"] == 5
assert s.FIREFOX_PREFS["browser.cache.memory.capacity"] > 0
assert s.FIREFOX_PREFS["browser.aboutwelcome.enabled"] is False
clean = s.scrub("socks5://user:px-secret-99@127.0.0.1:1080 refused")
assert "px-secret-99" not in clean
assert clean == "socks5://127.0.0.1:1080 refused"
joined = " ".join(s.FIREFOX_PREFS).lower()
for banned in ("webgl", "canvas", "useragent", "font"):
    assert banned not in joined, banned
assert isinstance(s.browser_rss_bytes(), int)
print("ok")
`, path.join(__dirname, "..", "sidecar")], { encoding: "utf8" });
  assert.equal(py.status, 0, py.stderr);
  assert.equal(py.stdout.trim(), "ok");
});

test("a normal page that only links challenge-platform is not an interstitial", () => {
  const html = `<html><head><title>Forex Contests</title><script src="/cdn-cgi/challenge-platform/scripts/jsd/main.js"></script></head><body><h1>Live contests</h1><p>${"trader ".repeat(20)}</p></body></html>`;
  const py = spawnSync("python3", ["-c", `
import json, sys
sys.path.insert(0, sys.argv[1])
import camoufox_server as s
html, title, mitigated = json.loads(sys.stdin.read())
print("1" if s.is_challenge(html, title, mitigated) else "0")
print("1" if s.is_challenge("<html><body><div id='challenge-running'></div></body></html>", "") else "0")
print("1" if s.is_challenge("<title>Just a moment...</title><body></body>", "") else "0")
print("1" if s.is_challenge("<html><body>x</body></html>", "", "challenge") else "0")
`, path.join(__dirname, "..", "sidecar")], {
    input: JSON.stringify([html, "Forex Contests", ""]),
    encoding: "utf8"
  });
  assert.equal(py.status, 0, py.stderr);
  assert.equal(py.stdout, "0\n1\n1\n1\n");
});

test("the localized interactive interstitial is a challenge and the checkbox gets clicked", () => {
  // Trimmed from the live /contests response: Russian title, hashed classes,
  // over 80 characters of text, no challenge-form or cf-turnstile markers.
  const html = `<!DOCTYPE html><html lang="ru-ru" dir="ltr"><head><title>Один момент…</title></head><body><div class="main-wrapper _e1df394b"><div class="main-content"><h1>www.myfxbook.com</h1><h2 class="_06aad300">Выполнение проверки безопасности</h2><p>Этот веб-сайт использует сервис безопасности для защиты от вредоносных ботов. Эта страница отображается, пока веб-сайт проверяет, что вы не бот.</p><div id="challenge-error-text">Enable JavaScript and cookies to continue</div></div></div><script>(function(){window._cf_chl_opt = {cType: 'interactive', cRay: 'a676b87faee01282'};var a = document.createElement('script');a.src = '/cdn-cgi/challenge-platform/h/b/orchestrate/chl_page/v1?ray=a676b87faee01282';document.getElementsByTagName('head')[0].appendChild(a);}());</script></body></html>`;
  const py = spawnSync("python3", ["-c", `
import json, sys
sys.path.insert(0, sys.argv[1])
import camoufox_server as s
html = sys.stdin.read()
assert s.is_challenge(html, "Один момент…") is True
assert s.is_challenge(html.replace("Один момент…", "")) is True
assert s.probe_waiting({"title": "Один момент…", "challenge": False, "interstitial": True, "chars": 200}) is True
assert s.probe_waiting({"title": "Trading Competitions", "challenge": False, "interstitial": False, "chars": 200}) is False
cleared = "<html><head><title>Contests</title><script src='/cdn-cgi/challenge-platform/scripts/jsd/main.js'></script></head><body>" + "trader " * 20 + "</body></html>"
assert s.is_challenge(cleared, "Contests") is False
assert s.turnstile_point({"x": 100, "y": 300, "width": 300, "height": 65}) == (128.0, 332.5)
assert s.turnstile_point({"x": 0, "y": 0, "width": 0, "height": 0}) is None
assert s.turnstile_point(None) is None
assert s.MAX_CLICKS >= 1 and s.CLICK_AFTER_S < s.CHALLENGE_WAIT_S
print("ok")
`, path.join(__dirname, "..", "sidecar")], { input: html, encoding: "utf8" });
  assert.equal(py.status, 0, py.stderr);
  assert.equal(py.stdout.trim(), "ok");
});

test("stop rejects a hung sidecar request within a second and keeps the process", async () => {
  const client = createCamoufoxClient({
    command: process.execPath,
    args: [path.join(__dirname, "fixtures", "fake-sidecar.js")],
    profileDir: os.tmpdir(),
    proxy: "",
    log() {}
  });
  try {
    await client.start();
    const started = Date.now();
    let caught = null;
    const hung = client.fetch("https://www.myfxbook.com/hang").catch((error) => {
      caught = error;
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    client.cancel();
    await hung;
    assert.ok(Date.now() - started < 1000);
    assert.equal(caught && caught.message, "stopped");
    const next = await client.fetch("https://www.myfxbook.com/members/a");
    assert.equal(next.status, 200);
  } finally {
    await client.close();
  }
});

test("the client pairs responses by id and restarts when the proxy changes", async () => {
  const client = createCamoufoxClient({
    command: process.execPath,
    args: [path.join(__dirname, "fixtures", "fake-sidecar.js")],
    profileDir: os.tmpdir(),
    proxy: "socks5://user:secret@127.0.0.1:1080",
    log() {}
  });
  try {
    const [first, second] = await Promise.all([
      client.fetch("https://www.myfxbook.com/members/a"),
      client.fetch("https://www.myfxbook.com/members/b")
    ]);
    assert.equal(first.status, 200);
    assert.match(first.text, /socks5:\/\/user:secret@127\.0\.0\.1:1080/);
    assert.equal(second.status, 200);
    const blocked = await client.fetch("https://www.myfxbook.com/cdn-cgi/challenge");
    assert.equal(blocked.challenge, true);
    assert.equal(blocked.status, 403);
    await client.useProxy("http://127.0.0.1:8080");
    const next = await client.fetch("https://www.myfxbook.com/contests");
    assert.match(next.text, /xhr=0/);
    assert.match(next.text, /http:\/\/127\.0\.0\.1:8080/);
    const paging = await client.fetch("https://www.myfxbook.com/paging.html?pt=24&p=1&id=22", { xhr: true });
    assert.equal(paging.status, 200);
    assert.match(paging.text, /xhr=1/);
  } finally {
    await client.close();
  }
});

test("after Cloudflare passes, documents are fetched inside the page and a challenge falls back to navigation", () => {
  const py = spawnSync("python3", ["-c", `
import asyncio, sys
sys.path.insert(0, sys.argv[1])
import camoufox_server as s

class Response:
    status = 200
    headers = {}

class Page:
    def __init__(self, url, replies):
        self.url = url
        self.replies = list(replies)
        self.gotos = []
        self.fetches = []
    async def evaluate(self, js, arg=None):
        if js == s.XHR_JS:
            self.fetches.append(arg)
            return self.replies.pop(0)
        return {"title": "Profile", "challenge": False, "chars": 200}
    async def goto(self, url, **kwargs):
        self.gotos.append(url)
        self.url = url
        return Response()
    async def content(self):
        return "<html>navigated</html>"
    async def title(self):
        return "Profile"
    async def wait_for_timeout(self, ms):
        pass
    async def wait_for_function(self, js, timeout=0):
        pass

profile = s.ORIGIN + "/members/alice"
page = Page(s.ORIGIN + "/contests", [{"status": 200, "text": "<html>alice</html>", "mitigated": "", "url": profile}])
out = asyncio.run(s.fetch_document(page, profile, 0))
assert out["status"] == 200 and out["html"] == "<html>alice</html>" and not out["challenge"], out
assert page.gotos == [] and page.fetches == [[profile, False]], (page.gotos, page.fetches)

page = Page(s.ORIGIN + "/contests", [{"status": 403, "text": "<title>Just a moment...</title>", "mitigated": "challenge"}])
out = asyncio.run(s.fetch_document(page, profile, 0))
assert page.gotos == [profile] and out["html"] == "<html>navigated</html>", (page.gotos, out)

page = Page("about:blank", [])
asyncio.run(s.fetch_document(page, profile, 0))
assert page.gotos == [profile] and page.fetches == []
page = Page(profile, [])
asyncio.run(s.fetch_document(page, s.ORIGIN + "/contests", 0))
assert page.gotos == [s.ORIGIN + "/contests"] and page.fetches == []

assert s.needs_navigation({"status": 0, "text": "", "error": "NetworkError"}) is True
assert s.needs_navigation({"status": 403, "text": "x" * 200, "mitigated": ""}) is True
assert s.needs_navigation({"status": 403, "text": "Sorry, you have been blocked", "mitigated": ""}) is False
assert s.needs_navigation({"status": 404, "text": "not found", "mitigated": ""}) is False
assert s.needs_navigation({"status": 200, "text": "<html>" + "trader " * 20 + "</html>", "mitigated": ""}) is False
print("ok")
`, path.join(__dirname, "..", "sidecar")], { encoding: "utf8" });
  assert.equal(py.status, 0, py.stderr);
  assert.equal(py.stdout.trim(), "ok");
});
