import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const SKILLS_ROOT = path.resolve(__dirname, "..", "skills");
export const SKILLS_EXTENSION_ID = "io.modelcontextprotocol/skills";

const DEFAULT_TTL_MS = 300_000;
const MIME_BY_EXT = {
  ".md": "text/markdown",
  ".mdx": "text/markdown",
  ".txt": "text/plain",
  ".json": "application/json",
  ".yaml": "application/yaml",
  ".yml": "application/yaml",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".ts": "text/typescript",
  ".py": "text/x-python",
  ".sh": "text/x-shellscript",
};

function mimeTypeFor(filePath) {
  return MIME_BY_EXT[path.extname(filePath).toLowerCase()] || "text/plain";
}

function sha256Digest(buf) {
  return `sha256:${crypto.createHash("sha256").update(buf).digest("hex")}`;
}

/**
 * Minimal, faithful YAML frontmatter parser for Agent Skills SKILL.md files.
 * Parses standard scalar key: value pairs (including quoted strings) verbatim.
 */
function parseFrontmatter(markdownText) {
  const m = markdownText.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!m) return null;
  const fm = {};
  for (const rawLine of m[1].split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const colonIdx = line.indexOf(":");
    if (colonIdx <= 0) continue;
    const key = line.slice(0, colonIdx).trim();
    let val = line.slice(colonIdx + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    } else if (val === "true") {
      val = true;
    } else if (val === "false") {
      val = false;
    } else if (/^-?\d+(\.\d+)?$/.test(val)) {
      val = Number(val);
    }
    fm[key] = val;
  }
  return typeof fm.name === "string" && typeof fm.description === "string" ? fm : null;
}

function walkFiles(dir, relPrefix = "") {
  const files = [];
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const abs = path.join(dir, entry.name);
    const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      files.push(...walkFiles(abs, rel));
    } else if (entry.isFile()) {
      files.push({ abs, rel, name: entry.name });
    }
  }
  return files;
}

/**
 * Loads all Agent Skills under SKILLS_ROOT into a SEP-2640 catalog:
 * - `skills`: Map<skillMdUri, SkillEntry>
 * - `files`: Map<fileUri, { uri, abs, name, mimeType, size, digest }>
 * - `dirs`: Map<dirUri, Array<Resource>>  (direct children, no trailing slash on dirUri)
 */
export function loadSkillsCatalog(rootDir = SKILLS_ROOT) {
  const skills = new Map();
  const files = new Map();
  const dirs = new Map();

  if (!fs.existsSync(rootDir)) {
    return { skills, files, dirs };
  }

  const topDirs = fs
    .readdirSync(rootDir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .sort((a, b) => a.name.localeCompare(b.name));

  for (const dirEntry of topDirs) {
    const skillDir = path.join(rootDir, dirEntry.name);
    const skillMdAbs = path.join(skillDir, "SKILL.md");
    if (!fs.existsSync(skillMdAbs)) continue;

    const rawSkillMd = fs.readFileSync(skillMdAbs);
    const frontmatter = parseFrontmatter(rawSkillMd.toString("utf8"));
    if (!frontmatter) continue;

    // SEP-2640 requires the final <skill-path> segment of uri to match frontmatter.name.
    const skillPath = frontmatter.name;
    const rootUri = `skill://${skillPath}`;
    const skillMdUri = `${rootUri}/SKILL.md`;

    const allFiles = walkFiles(skillDir);
    const skillResources = [];

    for (const f of allFiles) {
      const buf = fs.readFileSync(f.abs);
      const uri = `${rootUri}/${f.rel}`;
      const size = buf.byteLength;
      const digest = sha256Digest(buf);
      const mimeType = mimeTypeFor(f.abs);

      files.set(uri, { uri, abs: f.abs, name: f.name, mimeType, size, digest });
      skillResources.push({ uri, digest, size });
    }

    // Index every directory level (skill root + subdirectories) for `resources/directory/read`.
    const indexDir = (absDir, dirUri) => {
      const children = fs
        .readdirSync(absDir, { withFileTypes: true })
        .sort((a, b) => a.name.localeCompare(b.name));
      const directResources = [];
      for (const child of children) {
        const childAbs = path.join(absDir, child.name);
        const childUri = `${dirUri}/${child.name}`;
        if (child.isDirectory()) {
          directResources.push({
            uri: childUri,
            name: child.name,
            mimeType: "inode/directory",
          });
          indexDir(childAbs, childUri);
        } else if (child.isFile()) {
          directResources.push({
            uri: childUri,
            name: child.name,
            mimeType: mimeTypeFor(childAbs),
          });
        }
      }
      dirs.set(dirUri, directResources);
    };
    indexDir(skillDir, rootUri);

    skills.set(skillMdUri, {
      uri: skillMdUri,
      frontmatter,
      resources: skillResources,
    });
  }

  return { skills, files, dirs };
}

const ListSkillsRequestSchema = z.object({
  method: z.literal("skills/list"),
  params: z
    .object({
      cursor: z.string().optional(),
      _meta: z.record(z.string(), z.unknown()).optional(),
    })
    .optional(),
});

const GetSkillRequestSchema = z.object({
  method: z.literal("skills/get"),
  params: z.object({
    uri: z.string(),
    _meta: z.record(z.string(), z.unknown()).optional(),
  }),
});

const ReadResourceDirectoryRequestSchema = z.object({
  method: z.literal("resources/directory/read"),
  params: z.object({
    uri: z.string(),
    cursor: z.string().optional(),
    _meta: z.record(z.string(), z.unknown()).optional(),
  }),
});

/**
 * Registers SEP-2640 (`io.modelcontextprotocol/skills`) + base MCP Resources & Prompt
 * onto an `McpServer` instance.
 */
export function registerMcpSkills(mcpServer, rootDir = SKILLS_ROOT) {
  const initial = loadSkillsCatalog(rootDir);

  // Register every skill file as a standard MCP resource (`resources/list` + `resources/read`).
  for (const file of initial.files.values()) {
    const resourceName = file.uri.replace(/^skill:\/\//, "");
    mcpServer.registerResource(
      resourceName,
      file.uri,
      {
        title: file.name,
        description:
          file.name === "SKILL.md"
            ? initial.skills.get(file.uri)?.frontmatter?.description || "Agent Skill"
            : `Supporting reference for ${resourceName.split("/")[0]} skill`,
        mimeType: file.mimeType,
      },
      async (uri) => {
        // Re-read from disk so edits are reflected without stale cache mismatch on fresh gets.
        const current = loadSkillsCatalog(rootDir);
        const rec = current.files.get(uri.href);
        if (!rec) {
          throw new McpError(ErrorCode.InvalidParams, `Unknown skill resource: ${uri.href}`);
        }
        return {
          contents: [
            {
              uri: rec.uri,
              mimeType: rec.mimeType,
              text: fs.readFileSync(rec.abs, "utf8"),
            },
          ],
        };
      },
    );
  }

  // Register a standard MCP prompt as a fallback for hosts that haven't adopted SEP-2640 yet.
  for (const skill of initial.skills.values()) {
    mcpServer.registerPrompt(
      skill.frontmatter.name,
      {
        title: `${skill.frontmatter.name} skill`,
        description: skill.frontmatter.description,
      },
      async () => {
        const current = loadSkillsCatalog(rootDir);
        const file = current.files.get(skill.uri);
        const text = file ? fs.readFileSync(file.abs, "utf8") : "";
        return {
          description: skill.frontmatter.description,
          messages: [
            {
              role: "user",
              content: { type: "text", text },
            },
          ],
        };
      },
    );
  }

  // SEP-2640: skills/list
  mcpServer.server.setRequestHandler(ListSkillsRequestSchema, async () => {
    const current = loadSkillsCatalog(rootDir);
    return {
      resultType: "complete",
      skills: Array.from(current.skills.values()),
      ttlMs: DEFAULT_TTL_MS,
      cacheScope: "public",
    };
  });

  // SEP-2640: skills/get
  mcpServer.server.setRequestHandler(GetSkillRequestSchema, async (req) => {
    const current = loadSkillsCatalog(rootDir);
    const skill = current.skills.get(req.params.uri);
    if (!skill) {
      throw new McpError(ErrorCode.InvalidParams, `Unknown skill URI: ${req.params.uri}`);
    }
    return {
      resultType: "complete",
      skill,
      ttlMs: DEFAULT_TTL_MS,
      cacheScope: "public",
    };
  });

  // SEP-2640 optional: resources/directory/read
  mcpServer.server.setRequestHandler(ReadResourceDirectoryRequestSchema, async (req) => {
    const current = loadSkillsCatalog(rootDir);
    // SEP-2640: directory URIs have no trailing slash; non-directory or unknown URI -> -32602.
    const children = current.dirs.get(req.params.uri);
    if (!children) {
      throw new McpError(
        ErrorCode.InvalidParams,
        `Unknown or non-directory resource URI: ${req.params.uri}`,
      );
    }
    return {
      resultType: "complete",
      resources: children,
      ttlMs: DEFAULT_TTL_MS,
      cacheScope: "public",
    };
  });

  return initial;
}
