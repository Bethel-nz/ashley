//
// Filesystem tools for Ashley's personal knowledge base.
//
// Directory layout (inside $ASHLEY_DATA_DIR/wiki/):
//   wiki/
//     INDEX.md                      ← master topic list, compiler-maintained
//     {topic-slug}/
//       scout-{n}-{timestamp}.md   ← raw scout findings (written by research_task)
//       index.md                   ← compiled summary (written by compiler pass)
//       {concept}.md               ← concept articles (written by compiler pass)
//   outputs/
//     {topic-slug}/
//       {query-slug}-{timestamp}.md ← Ashley's answers saved for reuse
//
// Rules:
//   - Scouts write only to wiki/{topic}/scout-*.md
//   - The compiler owns wiki/{topic}/index.md and concept files
//   - Ashley reads wiki/, writes outputs/
//   - Memvid ingests wiki/ periodically for semantic search (future)

import { existsSync, mkdirSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import type { ToolRegistry } from "./registry";

// Dirs are computed lazily at call time so tests can override ASHLEY_DATA_DIR
// by setting process.env before calling any wiki function.
function dataDir(): string {
  return process.env.ASHLEY_DATA_DIR ?? `${process.env.HOME}/.ashley`;
}
function wikiDir(): string {
  return path.join(dataDir(), "wiki");
}
function outputsDir(): string {
  return path.join(dataDir(), "outputs");
}

/** Called at startup — create dirs if missing. */
export function ensureWikiDirs(): void {
  mkdirSync(wikiDir(), { recursive: true });
  mkdirSync(outputsDir(), { recursive: true });
}

/** Sanitise a topic name into a safe directory slug. */
export function topicSlug(topic: string): string {
  return topic
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 80);
}

/** ISO timestamp safe for filenames. */
function fileTs(): string {
  return new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
}

// ── Scout write (called internally by research_task) ─────────────────────────

/**
 * Write a scout's raw findings to wiki/{slug}/scout-{n}-{ts}.md.
 * Returns the file path written.
 */
export async function writeScoutFindings(
  slug: string,
  scoutIndex: number,
  content: string,
): Promise<string> {
  const dir = path.join(wikiDir(), slug);
  // Side-effect: creates the directory structure synchronously on disk if it doesn't exist before writing.
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `scout-${scoutIndex}-${fileTs()}.md`);
  await Bun.write(file, content);
  return file;
}

// ── Tool implementations ──────────────────────────────────────────────────────

export function registerWikiTools(registry: ToolRegistry): void {
  registry.register({
    name: "list_wiki",
    description:
      "List all topics Ashley has already researched. Always check this before spawning new research — the topic may already be cached and fresh (< 24h). Returns topic slugs, last-updated timestamps, and whether an index.md exists.",
    input_schema: {
      type: "object",
      properties: {},
      required: [],
    },
    requiresApproval: false,
    execute: async () => {
      if (!existsSync(wikiDir())) return { topics: [] };

      const entries = readdirSync(wikiDir(), { withFileTypes: true });
      const topics = entries
        .filter((e) => e.isDirectory())
        .map((e) => {
          const dir = path.join(wikiDir(), e.name);
          const files = readdirSync(dir);
          const indexExists = files.includes("index.md");
          const latest = files
            .map((f) => statSync(path.join(dir, f)).mtimeMs)
            .reduce((a, b) => Math.max(a, b), 0);
          const ageHours = (Date.now() - latest) / 3_600_000;
          return {
            slug: e.name,
            index_compiled: indexExists,
            age_hours: Math.round(ageHours * 10) / 10,
            fresh: ageHours < 24,
            files: files.length,
          };
        });

      return { topics };
    },
  });

  registry.register({
    name: "read_wiki",
    description:
      "Read compiled wiki content for a topic. If index.md exists, returns it first (compiled summary). Then appends all scout-*.md raw findings. Use after research_task completes, or to ground an answer in prior research.",
    input_schema: {
      type: "object",
      properties: {
        topic_slug: {
          type: "string",
          description:
            "The topic slug from list_wiki (e.g. 'm3-gpu-benchmarks')",
        },
        include_raw: {
          type: "boolean",
          description:
            "Include raw scout files in addition to compiled index. Default false — only return index.md if available.",
        },
      },
      required: ["topic_slug"],
    },
    requiresApproval: false,
    execute: async (input) => {
      const slug = input.topic_slug as string;
      const includeRaw = (input.include_raw as boolean) ?? false;
      const dir = path.join(wikiDir(), slug);

      if (!existsSync(dir)) {
        return { found: false, content: null };
      }

      const files = readdirSync(dir).sort();
      const parts: string[] = [];

      // Compiled index always comes first — scouts are appended after
      const indexPath = path.join(dir, "index.md");
      if (await Bun.file(indexPath).exists()) {
        parts.push(`# Wiki: ${slug}\n\n${await Bun.file(indexPath).text()}`);
      }

      // Include concept articles (non-scout, non-index markdown)
      const conceptFiles = files.filter(
        (f) => f.endsWith(".md") && f !== "index.md" && !f.startsWith("scout-"),
      );
      for (const f of conceptFiles) {
        parts.push(
          `\n## ${f.replace(".md", "")}\n\n${await Bun.file(path.join(dir, f)).text()}`,
        );
      }

      // Raw scout files (optional)
      if (includeRaw || parts.length === 0) {
        const scoutFiles = files.filter((f) => f.startsWith("scout-"));
        for (const f of scoutFiles) {
          parts.push(
            `\n## ${f}\n\n${await Bun.file(path.join(dir, f)).text()}`,
          );
        }
      }

      if (parts.length === 0) {
        return {
          found: true,
          content: "(no content yet — scouts may still be running)",
        };
      }

      return { found: true, content: parts.join("\n\n") };
    },
  });

  registry.register({
    name: "write_output",
    description:
      "Save a detailed answer or report to the knowledge base outputs directory. Use for complex answers that took significant research — saves them for reuse and later Memvid ingestion.",
    input_schema: {
      type: "object",
      properties: {
        topic_slug: {
          type: "string",
          description: "Topic this output belongs to",
        },
        query_slug: {
          type: "string",
          description:
            "Short identifier for the question answered (e.g. 'best-gpu-for-ml')",
        },
        content: {
          type: "string",
          description: "The full answer/report in markdown",
        },
      },
      required: ["topic_slug", "query_slug", "content"],
    },
    requiresApproval: false,
    execute: async (input) => {
      const topicSlug = input.topic_slug as string;
      const querySlug = input.query_slug as string;
      const content = input.content as string;

      const dir = path.join(outputsDir(), topicSlug);
      mkdirSync(dir, { recursive: true });
      const file = path.join(dir, `${querySlug}-${fileTs()}.md`);
      await Bun.write(file, content);

      return { saved: true, path: file };
    },
  });
}
