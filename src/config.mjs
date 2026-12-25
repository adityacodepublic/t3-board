import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT_DIR = path.resolve(__dirname, "..");
export const STATE_DIR = process.env.T3_BOARD_STATE_DIR || path.join(ROOT_DIR, ".bridge-state");

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

export function assertLoopbackUrl(rawUrl, label) {
  let parsed;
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

export const BOARD_URL = assertLoopbackUrl(
  process.env.BOARD_URL || "http://127.0.0.1:4100/api/board",
  "BOARD_URL",
);

export const BRIDGE_HOST = "127.0.0.1";
export const BRIDGE_PORT = Number(process.env.T3_BOARD_BRIDGE_PORT || 4101);
export const BRIDGE_URL = `http://${BRIDGE_HOST}:${BRIDGE_PORT}`;

export const T3_MCP_URL = assertLoopbackUrl(
  process.env.T3_MCP_URL || "http://127.0.0.1:3773/mcp",
  "T3_MCP_URL",
);

export const T3_CLI_PATH =
  process.env.T3_CLI_PATH ||
  (process.platform === "win32"
    ? path.join(process.env.USERPROFILE || "", ".t3", "bin", "t3.cmd")
    : "t3");

export function ensureStateDir() {
  fs.mkdirSync(STATE_DIR, { recursive: true });
}

export function readJsonFile(filename, fallback) {
  ensureStateDir();
  const full = path.join(STATE_DIR, filename);
  if (!fs.existsSync(full)) return fallback;
  try {
    return JSON.parse(fs.readFileSync(full, "utf8"));
  } catch {
    return fallback;
  }
}

export function writeJsonFile(filename, data) {
  ensureStateDir();
  const full = path.join(STATE_DIR, filename);
  const tmp = `${full}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), "utf8");
  fs.renameSync(tmp, full);
}
