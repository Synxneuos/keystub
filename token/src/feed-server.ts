// Serves the public feed (data/<cluster>/feed) read-only, so the website can show every burn and every holder payout.
// Only GET of index.json, days/YYYY-MM-DD.json and w/<n>.json; nothing else on disk is reachable.
// Put it behind HTTPS (Caddy / nginx) and set VITE_TOKEN_FEED on the website to that URL.
import http from "http";
import fs from "fs";
import path from "path";
import { FEED } from "./feed";

const PORT = Number(process.env.FEED_PORT || 8787);
const HOST = process.env.FEED_HOST || "127.0.0.1";
const OK = /^\/(index\.json|days\/\d{4}-\d{2}-\d{2}\.json|w\/\d{1,3}\.json)$/;

http.createServer((req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("X-Content-Type-Options", "nosniff");
  if (req.method !== "GET" && req.method !== "HEAD") { res.writeHead(405).end(); return; }
  const u = (req.url || "/").split("?")[0];
  if (!OK.test(u)) { res.writeHead(404).end(); return; }
  fs.readFile(path.join(FEED, u), (e, d) => {
    if (e) { res.writeHead(404).end(); return; }
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
    res.end(req.method === "HEAD" ? undefined : d);
  });
}).listen(PORT, HOST, () => console.log(`[feed] ${FEED} on http://${HOST}:${PORT}`));
