import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  BOARD_DIR,
  BOARD_PORT,
  BOARD_URL,
  BRIDGE_URL,
  ROOT_DIR,
  STATE_DIR,
  ensureStateDir,
} from "./config.mjs";

ensureStateDir();

const LOCK_FILE = path.join(STATE_DIR, "supervisor.pid");
const LOG_FILE = path.join(STATE_DIR, "supervisor.log");
const BOARD_CLI = path.join(ROOT_DIR, "node_modules", "@vercel", "board", "dist", "cli.mjs");
const DAEMON_SCRIPT = path.join(ROOT_DIR, "src", "bridge-daemon.mjs");

function log(msg) {
  const line = `[${new Date().toISOString()}] ${msg}\n`;
  try {
    fs.appendFileSync(LOG_FILE, line, "utf8");
  } catch {}
  try {
    process.stderr.write(line);
  } catch {}
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function isHttpUp(url) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(1200) });
    return res.status < 500;
  } catch {
    return false;
  }
}

async function waitForUrl(url, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await isHttpUp(url)) return true;
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
}

// Single-instance guard: exit cleanly if another supervisor or both services are already running.
if (fs.existsSync(LOCK_FILE)) {
  try {
    const existingPid = Number(fs.readFileSync(LOCK_FILE, "utf8").trim());
    if (existingPid !== process.pid && isPidAlive(existingPid)) {
      log(`Supervisor already running (pid ${existingPid}); exiting duplicate.`);
      process.exit(0);
    }
  } catch {}
}
fs.writeFileSync(LOCK_FILE, String(process.pid), "utf8");

let shuttingDown = false;
const children = new Set();

function cleanup() {
  if (shuttingDown) return;
  shuttingDown = true;
  for (const child of children) {
    try {
      child.kill();
    } catch {}
  }
  try {
    if (fs.existsSync(LOCK_FILE) && Number(fs.readFileSync(LOCK_FILE, "utf8").trim()) === process.pid) {
      fs.unlinkSync(LOCK_FILE);
    }
  } catch {}
}

process.on("SIGINT", () => {
  cleanup();
  process.exit(0);
});
process.on("SIGTERM", () => {
  cleanup();
  process.exit(0);
});
process.on("exit", cleanup);

function supervise(name, args, extraEnv = {}) {
  let backoffMs = 1000;
  const startChild = () => {
    if (shuttingDown) return;
    log(`Starting ${name}...`);
    const child = spawn(process.execPath, args, {
      cwd: ROOT_DIR,
      env: { ...process.env, ...extraEnv },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    children.add(child);
    const startedAt = Date.now();

    child.stdout?.on("data", (chunk) => {
      for (const l of chunk.toString("utf8").split(/\r?\n/).filter(Boolean)) {
        log(`[${name}] ${l}`);
      }
    });
    child.stderr?.on("data", (chunk) => {
      for (const l of chunk.toString("utf8").split(/\r?\n/).filter(Boolean)) {
        log(`[${name}] ${l}`);
      }
    });

    child.once("exit", (code, signal) => {
      children.delete(child);
      if (shuttingDown) return;
      const livedMs = Date.now() - startedAt;
      backoffMs = livedMs > 15_000 ? 1000 : Math.min(backoffMs * 2, 15_000);
      log(`${name} exited (code=${code}, signal=${signal}); restarting in ${backoffMs}ms.`);
      setTimeout(startChild, backoffMs);
    });
  };
  startChild();
}

async function main() {
  const boardHealthUrl = new URL(BOARD_URL).origin;
  const bridgeHealthUrl = `${BRIDGE_URL}/health`;

  if (await isHttpUp(bridgeHealthUrl)) {
    log(`Bridge already healthy at ${bridgeHealthUrl}; exiting.`);
    cleanup();
    process.exit(0);
  }

  if (!(await isHttpUp(boardHealthUrl))) {
    supervise("vb-serve", [
      BOARD_CLI,
      "serve",
      "--no-open",
      "--port",
      String(BOARD_PORT),
      "--dir",
      BOARD_DIR,
    ]);
    const boardReady = await waitForUrl(boardHealthUrl, 15_000);
    if (!boardReady) {
      log(`Timed out waiting for local Board at ${boardHealthUrl}.`);
    } else {
      log(`Local Board ready at ${BOARD_URL}.`);
    }
  } else {
    log(`Local Board already running at ${BOARD_URL}; reusing it.`);
  }

  supervise("bridge-daemon", [DAEMON_SCRIPT], { BOARD_URL });
  const bridgeReady = await waitForUrl(bridgeHealthUrl, 15_000);
  log(
    bridgeReady
      ? `Supervisor active: Board (${BOARD_URL}) + Bridge (${BRIDGE_URL}).`
      : `Bridge did not respond within 15s; supervisor will keep retrying.`,
  );
}

main().catch((err) => {
  log(`Supervisor fatal error: ${err?.stack || err}`);
  cleanup();
  process.exit(1);
});
