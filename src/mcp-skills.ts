import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const SKILLS_ROOT = path.resolve(__dirname, "..", "skills");
export const SKILLS_EXTENSION_ID = "io.modelcontextprotocol/skills";

const DEFAULT_TTL_MS = 300_000;
const MIME_BY_EXT: Record<string, string> = {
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

export interface SkillFrontmatter {
  name: string;
  description: string;
  [key: string]: string | number | boolean;
}

export interface SkillFileEntry {
  uri: string;
  abs: string;
  name: string;
  mimeType: string;
  size: number;
  digest: string;
}

export interface SkillEntry {
  uri: string;
  frontmatter: SkillFrontmatter;
  resources: Array<{ uri: string; digest: string; size: number }>;
}

export interface SkillDirResource {
  uri: string;
  name: string;
  mimeType: string;
}

export interface SkillsCatalog {
  skills: Map<string, SkillEntry>;
  files: Map<string, SkillFileEntry>;
  dirs: Map<string, SkillDirResource[]>;
}

function mimeTypeFor(filePath: string): string {
  return MIME_BY_EXT[path.extname(filePath).toLowerCase()] || "text/plain";
}

function sha256Digest(buf: Buffer): string {
  return `sha256:${crypto.createHash("sha256").update(buf).digest("hex")}`;
}

function parseFrontmatter(markdownText: string): SkillFrontmatter | null {
  const m = markdownText.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!m) return null;
  const fm: Record<string, string | number | boolean> = {};
  for (const rawLine of m[1].split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const colonIdx = line.indexOf(":");
    if (colonIdx <= 0) continue;
    const key = line.slice(0, colonIdx).trim();
    const rawVal = line.slice(colonIdx + 1).trim();
    let val: string | number | boolean = rawVal;
    if (
      (rawVal.startsWith('"') && rawVal.endsWith('"')) ||
      (rawVal.startsWith("'") && rawVal.endsWith("'"))
    ) {
      val = rawVal.slice(1, -1);
    } else if (rawVal === "true") {
      val = true;
    } else if (rawVal === "false") {
      val = false;
    } else if (/^-?\d+(\.\d+)?$/.test(rawVal)) {
      val = Number(rawVal);
    }
    fm[key] = val;
  }
  return typeof fm.name === "string" && typeof fm.description === "string"
    ? (fm as SkillFrontmatter)
    : null;
}

function walkFiles(dir: string, relPrefix = ""): Array<{ abs: string; rel: string; name: string }> {
  const files: Array<{ abs: string; rel: string; name: string }> = [];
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
 * Loads all Agent Skills under SKILLS_ROOT into a SEP-2640 catalog.
 */
export function loadSkillsCatalog(rootDir = SKILLS_ROOT): SkillsCatalog {
  const skills = new Map<string, SkillEntry>();
  const files = new Map<string, SkillFileEntry>();
  const dirs = new Map<string, SkillDirResource[]>();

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

    const skillPath = frontmatter.name;
    const rootUri = `skill://${skillPath}`;
    const skillMdUri = `${rootUri}/SKILL.md`;

    const allFiles = walkFiles(skillDir);
    const skillResources: Array<{ uri: string; digest: string; size: number }> = [];

    for (const f of allFiles) {
      const buf = fs.readFileSync(f.abs);
      const uri = `${rootUri}/${f.rel}`;
      const size = buf.byteLength;
      const digest = sha256Digest(buf);
      const mimeType = mimeTypeFor(f.abs);

      files.set(uri, { uri, abs: f.abs, name: f.name, mimeType, size, digest });
      skillResources.push({ uri, digest, size });
    }

    const indexDir = (absDir: string, dirUri: string): void => {
      const children = fs
        .readdirSync(absDir, { withFileTypes: true })
        .sort((a, b) => a.name.localeCompare(b.name));
      const directResources: SkillDirResource[] = [];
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
export function registerMcpSkills(mcpServer: McpServer, rootDir = SKILLS_ROOT): SkillsCatalog {
  const initial = loadSkillsCatalog(rootDir);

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

  mcpServer.server.setRequestHandler(ListSkillsRequestSchema, async () => {
    const current = loadSkillsCatalog(rootDir);
    return {
      resultType: "complete",
      skills: Array.from(current.skills.values()),
      ttlMs: DEFAULT_TTL_MS,
      cacheScope: "public",
    };
  });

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

  mcpServer.server.setRequestHandler(ReadResourceDirectoryRequestSchema, async (req) => {
    const current = loadSkillsCatalog(rootDir);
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
