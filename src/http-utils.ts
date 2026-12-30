import fs from "node:fs";
import type http from "node:http";
import path from "node:path";
import { STATE_DIR, ensureStateDir } from "./config.ts";

const LOG_FILE = path.join(STATE_DIR, "bridge.log");

export function quietSqliteWarning(): void {
  const origEmitWarning = process.emitWarning;
  process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
    const msg = typeof warning === "string" ? warning : warning?.message || "";
    if (/SQLite is an experimental feature/.test(msg)) return;
    return (origEmitWarning as (...args: unknown[]) => void).call(process, warning, ...rest);
  }) as typeof process.emitWarning;
}

export function appendLog(line: string): void {
  try {
    ensureStateDir();
    fs.appendFileSync(LOG_FILE, `[${new Date().toISOString()}] ${line}\n`, "utf8");
  } catch {}
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function readBody(req: http.IncomingMessage): Promise<Record<string, any>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw) as Record<string, any>);
      } catch (err) {
        reject(new Error(`Invalid JSON body: ${(err as Error).message}`));
      }
    });
    req.on("error", reject);
  });
}

export function sendJson(res: http.ServerResponse, status: number, data: unknown): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(data));
}

export async function forwardWebHandler(
  handler: (req: Request) => Promise<Response> | Response,
  origin: string,
  req: http.IncomingMessage,
  res: http.ServerResponse,
): Promise<void> {
  const controller = new AbortController();
  res.on("close", () => controller.abort());
  try {
    let body: Uint8Array<ArrayBuffer> | undefined;
    if (req.method !== "GET" && req.method !== "HEAD") {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      if (chunks.length > 0) {
        const buf = Buffer.concat(chunks);
        body = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
      }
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
    const outHeaders: Record<string, string> = {};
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
      sendJson(res, 500, { ok: false, error: (err as Error)?.message || String(err) });
    } else {
      res.end();
    }
  }
}
