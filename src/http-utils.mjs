import fs from "node:fs";
import path from "node:path";
import { STATE_DIR, ensureStateDir } from "./config.mjs";

const LOG_FILE = path.join(STATE_DIR, "bridge.log");

export function quietSqliteWarning() {
  const origEmitWarning = process.emitWarning;
  process.emitWarning = (warning, ...rest) => {
    const msg = typeof warning === "string" ? warning : warning?.message || "";
    if (/SQLite is an experimental feature/.test(msg)) return;
    return origEmitWarning.call(process, warning, ...rest);
  };
}

export function appendLog(line) {
  try {
    ensureStateDir();
    fs.appendFileSync(LOG_FILE, `[${new Date().toISOString()}] ${line}\n`, "utf8");
  } catch {}
}

export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (err) {
        reject(new Error(`Invalid JSON body: ${err.message}`));
      }
    });
    req.on("error", reject);
  });
}

export function sendJson(res, status, data) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(data));
}

export async function forwardWebHandler(handler, origin, req, res) {
  const controller = new AbortController();
  res.on("close", () => controller.abort());
  try {
    let body;
    if (req.method !== "GET" && req.method !== "HEAD") {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      if (chunks.length > 0) body = new Uint8Array(Buffer.concat(chunks));
    }
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) {
      if (typeof v === "string") headers.set(k, v);
      else if (Array.isArray(v)) for (const item of v) headers.append(k, item);
    }
    const webReq = new Request(`${origin}${req.url || "/"}`, {
      method: req.method || "GET",
      headers,
      ...(body ? { body } : {}),
      signal: controller.signal,
    });
    const webRes = await handler(webReq);
    const outHeaders = {};
    webRes.headers.forEach((value, key) => {
      outHeaders[key] = value;
    });
    res.writeHead(webRes.status, outHeaders);
    if (webRes.body) {
      try {
        for await (const chunk of webRes.body) res.write(chunk);
      } catch {}
    }
    res.end();
  } catch (err) {
    if (!res.headersSent) {
      sendJson(res, 500, { ok: false, error: err?.message || String(err) });
    } else {
      res.end();
    }
  }
}
