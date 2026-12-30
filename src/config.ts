import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT_DIR = path.resolve(__dirname, "..");
export const BOARD_DIR = process.env.T3_BOARD_DIR || path.join(ROOT_DIR, ".board");
export const STATE_DIR = process.env.T3_BOARD_STATE_DIR || path.join(ROOT_DIR, ".bridge-state");

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

export function assertLoopbackUrl(rawUrl: string, label: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`${label} is not a valid URL: ${rawUrl}`);
  }
  if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new Error(
      `Refusing non-local ${label} (${rawUrl}). Local-only mode only allows loopback addresses (127.0.0.1 / localhost / ::1).`,
    );
  }
  return parsed.toString().replace(/\/+$/, "");
}

export const BRIDGE_HOST = "127.0.0.1";
export const BRIDGE_PORT = Number(
  process.env.T3_BOARD_PORT || process.env.T3_BOARD_BRIDGE_PORT || 4100,
);
export const BRIDGE_URL = `http://${BRIDGE_HOST}:${BRIDGE_PORT}`;

export const BOARD_URL = assertLoopbackUrl(
  process.env.BOARD_URL || `${BRIDGE_URL}/api/board`,
  "BOARD_URL",
);

export function ensureStateDir(): void {
  fs.mkdirSync(STATE_DIR, { recursive: true });
}

export function readJsonFile<T>(filename: string, fallback: T): T {
  ensureStateDir();
  const full = path.join(STATE_DIR, filename);
  if (!fs.existsSync(full)) return fallback;
  try {
    return JSON.parse(fs.readFileSync(full, "utf8")) as T;
  } catch {
    return fallback;
  }
}

export function writeJsonFile(filename: string, data: unknown): void {
  ensureStateDir();
  const full = path.join(STATE_DIR, filename);
  const tmp = `${full}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), "utf8");
  fs.renameSync(tmp, full);
}
