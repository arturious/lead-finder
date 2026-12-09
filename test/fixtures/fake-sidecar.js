const readline = require("readline");

if (process.argv.includes("--never-ready")) {
  process.stderr.write("launch failed socks5://user:px-secret-99@10.0.0.1:1080\n");
  setInterval(() => {}, 1000);
  return;
}

process.stdout.write(`${JSON.stringify({ ready: true })}\n`);
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.cmd === "stop") return;
  if (msg.cmd === "quit") process.exit(0);
  if (String(msg.url || "").includes("/hang")) return;
  const challenge = process.argv.includes("--always-challenge") || String(msg.url || "").includes("challenge");
  process.stdout.write(`${JSON.stringify({
    id: msg.id,
    status: challenge ? 403 : 200,
    html: challenge ? "<title>Just a moment...</title> challenge-platform" : `ok xhr=${msg.xhr ? "1" : "0"} ${process.env.LEADFINDER_PROXY || ""}`,
    finalUrl: msg.url,
    ms: 15,
    challenge
  })}\n`);
});
