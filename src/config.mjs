import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT_DIR = path.resolve(__dirname, "..");
export const BOARD_DIR = process.env.T3_BOARD_DIR || path.join(ROOT_DIR, ".board");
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

function detectT3McpUrl() {
  if (process.env.T3_MCP_URL) return process.env.T3_MCP_URL;
  if (process.env.T3_ACP_MCP_ENDPOINT) return process.env.T3_ACP_MCP_ENDPOINT;
  const runtimeFile = path.join(os.homedir(), ".t3", "userdata", "server-runtime.json");
  try {
    if (fs.existsSync(runtimeFile)) {
      const info = JSON.parse(fs.readFileSync(runtimeFile, "utf8"));
      if (typeof info?.origin === "string" && info.origin.trim()) {
        return `${info.origin.replace(/\/+$/, "")}/mcp`;
      }
      if (Number.isInteger(info?.port) && info.port > 0) {
        return `http://127.0.0.1:${info.port}/mcp`;
      }
    }
  } catch {}
  return "http://127.0.0.1:3773/mcp";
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
export const BOARD_PORT = Number(new URL(BOARD_URL).port || BRIDGE_PORT);

export const T3_MCP_URL = assertLoopbackUrl(detectT3McpUrl(), "T3_MCP_URL");

export const T3_CLI_PATH =
  process.env.T3_CLI_PATH ||
  process.env.T3CODE_CLI_PATH ||
  (process.platform === "win32"
    ? path.join(os.homedir(), ".t3", "bin", "t3.cmd")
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
