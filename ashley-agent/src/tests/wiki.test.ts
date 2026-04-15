import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { ToolRegistry } from "../tools/registry";
import {
  ensureWikiDirs,
  registerWikiTools,
  topicSlug,
  writeScoutFindings,
} from "../tools/wiki";

// Each test gets a fresh temp dir — prevents cross-test pollution and
// avoids touching the real ~/.ashley directory.
let tmpDir: string;

beforeEach(() => {
  tmpDir = mkdtempSync(path.join(os.tmpdir(), "ashley-wiki-test-"));
  process.env.ASHLEY_DATA_DIR = tmpDir;
});

afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true });
  delete process.env.ASHLEY_DATA_DIR;
});

// Helper: build a registry with wiki tools registered
function makeRegistry(): ToolRegistry {
  const registry = new ToolRegistry();
  registerWikiTools(registry);
  return registry;
}

const approve = async () => true;

// ── topicSlug ─────────────────────────────────────────────────────────────────

describe("topicSlug", () => {
  it("lowercases and hyphenates spaces", () => {
    expect(topicSlug("M3 GPU Benchmarks")).toBe("m3-gpu-benchmarks");
  });

  it("strips leading and trailing hyphens", () => {
    expect(topicSlug("  rust async  ")).toBe("rust-async");
  });

  it("collapses repeated separators", () => {
    expect(topicSlug("foobar___baz")).toBe("foobar-baz");
  });

  it("truncates to 80 chars", () => {
    const long = "a".repeat(100);
    expect(topicSlug(long).length).toBe(80);
  });
});

// ── ensureWikiDirs ────────────────────────────────────────────────────────────

describe("ensureWikiDirs", () => {
  it("creates wiki/ and outputs/ under ASHLEY_DATA_DIR", () => {
    ensureWikiDirs();
    expect(existsSync(path.join(tmpDir, "wiki"))).toBe(true);
    expect(existsSync(path.join(tmpDir, "outputs"))).toBe(true);
  });

  it("is idempotent — safe to call twice", () => {
    ensureWikiDirs();
    expect(() => ensureWikiDirs()).not.toThrow();
  });
});

// ── writeScoutFindings ────────────────────────────────────────────────────────

describe("writeScoutFindings", () => {
  it("writes content to wiki/{slug}/scout-{n}-{ts}.md", async () => {
    ensureWikiDirs();
    const filePath = await writeScoutFindings(
      "m3-gpu",
      1,
      "## Findings\nsome data",
    );
    expect(existsSync(filePath)).toBe(true);
    expect(readFileSync(filePath, "utf8")).toContain("some data");
  });

  it("filename starts with scout-1-", async () => {
    ensureWikiDirs();
    const filePath = await writeScoutFindings("rust-async", 1, "content");
    expect(path.basename(filePath)).toMatch(/^scout-1-/);
  });

  it("creates topic dir if missing", async () => {
    ensureWikiDirs();
    await writeScoutFindings("new-topic", 0, "data");
    expect(existsSync(path.join(tmpDir, "wiki", "new-topic"))).toBe(true);
  });

  it("different scout indices produce different files", async () => {
    ensureWikiDirs();
    const f1 = await writeScoutFindings("topic", 1, "scout 1");
    const f2 = await writeScoutFindings("topic", 2, "scout 2");
    expect(f1).not.toBe(f2);
    expect(path.basename(f1)).toMatch(/^scout-1-/);
    expect(path.basename(f2)).toMatch(/^scout-2-/);
  });
});

// ── list_wiki ─────────────────────────────────────────────────────────────────

describe("list_wiki", () => {
  it("returns empty array when wiki dir does not exist", async () => {
    const registry = makeRegistry();
    const result = (await registry.dispatch("list_wiki", {}, approve)) as any;
    expect(result.topics).toEqual([]);
  });

  it("lists a topic with no index as not compiled", async () => {
    ensureWikiDirs();
    await writeScoutFindings("m3-gpu", 1, "raw findings");

    const registry = makeRegistry();
    const result = (await registry.dispatch("list_wiki", {}, approve)) as any;

    expect(result.topics).toHaveLength(1);
    expect(result.topics[0].slug).toBe("m3-gpu");
    expect(result.topics[0].index_compiled).toBe(false);
    expect(result.topics[0].files).toBe(1);
  });

  it("marks topic as compiled when index.md exists", async () => {
    ensureWikiDirs();
    const dir = path.join(tmpDir, "wiki", "rust-async");
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, "index.md"), "# Summary");
    await writeScoutFindings("rust-async", 1, "raw");

    const registry = makeRegistry();
    const result = (await registry.dispatch("list_wiki", {}, approve)) as any;

    const topic = result.topics.find((t: any) => t.slug === "rust-async");
    expect(topic.index_compiled).toBe(true);
    expect(topic.files).toBe(2); // index.md + scout-1-*.md
  });

  it("marks a just-written topic as fresh", async () => {
    ensureWikiDirs();
    await writeScoutFindings("fresh-topic", 1, "data");

    const registry = makeRegistry();
    const result = (await registry.dispatch("list_wiki", {}, approve)) as any;

    expect(result.topics[0].fresh).toBe(true);
    expect(result.topics[0].age_hours).toBeLessThan(1);
  });
});

// ── read_wiki ─────────────────────────────────────────────────────────────────

describe("read_wiki", () => {
  it("returns found:false for unknown topic", async () => {
    ensureWikiDirs();
    const registry = makeRegistry();
    const result = (await registry.dispatch(
      "read_wiki",
      { topic_slug: "does-not-exist" },
      approve,
    )) as any;
    expect(result.found).toBe(false);
    expect(result.content).toBeNull();
  });

  it("returns raw scout content when no index.md exists", async () => {
    ensureWikiDirs();
    await writeScoutFindings(
      "m3-gpu",
      1,
      "## Reddit findings\nsome benchmark data",
    );

    const registry = makeRegistry();
    const result = (await registry.dispatch(
      "read_wiki",
      { topic_slug: "m3-gpu" },
      approve,
    )) as any;

    expect(result.found).toBe(true);
    expect(result.content).toContain("Reddit findings");
    expect(result.content).toContain("some benchmark data");
  });

  it("returns index.md first when it exists, without raw by default", async () => {
    ensureWikiDirs();
    const dir = path.join(tmpDir, "wiki", "rust-async");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      path.join(dir, "index.md"),
      "# Compiled Summary\nclean content",
    );
    await writeScoutFindings("rust-async", 1, "raw messy scout data");

    const registry = makeRegistry();
    const result = (await registry.dispatch(
      "read_wiki",
      { topic_slug: "rust-async", include_raw: false },
      approve,
    )) as any;

    expect(result.content).toContain("Compiled Summary");
    expect(result.content).not.toContain("raw messy scout data");
  });

  it("includes raw scout files when include_raw:true", async () => {
    ensureWikiDirs();
    const dir = path.join(tmpDir, "wiki", "rust-async");
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, "index.md"), "# Compiled Summary");
    await writeScoutFindings("rust-async", 1, "raw scout data");

    const registry = makeRegistry();
    const result = (await registry.dispatch(
      "read_wiki",
      { topic_slug: "rust-async", include_raw: true },
      approve,
    )) as any;

    expect(result.content).toContain("Compiled Summary");
    expect(result.content).toContain("raw scout data");
  });

  it("includes concept articles between index and raw", async () => {
    ensureWikiDirs();
    const dir = path.join(tmpDir, "wiki", "ml-basics");
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, "index.md"), "# Index");
    writeFileSync(
      path.join(dir, "backpropagation.md"),
      "## Backprop explanation",
    );

    const registry = makeRegistry();
    const result = (await registry.dispatch(
      "read_wiki",
      { topic_slug: "ml-basics" },
      approve,
    )) as any;

    expect(result.content).toContain("# Index");
    expect(result.content).toContain("Backprop explanation");
  });

  it("returns placeholder when topic dir exists but is empty", async () => {
    ensureWikiDirs();
    mkdirSync(path.join(tmpDir, "wiki", "empty-topic"), { recursive: true });

    const registry = makeRegistry();
    const result = (await registry.dispatch(
      "read_wiki",
      { topic_slug: "empty-topic" },
      approve,
    )) as any;

    expect(result.found).toBe(true);
    expect(result.content).toContain("no content yet");
  });
});

// ── write_output ──────────────────────────────────────────────────────────────

describe("write_output", () => {
  it("writes markdown to outputs/{topic}/{query}-{ts}.md", async () => {
    ensureWikiDirs();
    const registry = makeRegistry();
    const result = (await registry.dispatch(
      "write_output",
      {
        topic_slug: "m3-gpu",
        query_slug: "best-for-ml",
        content: "# Answer\nThe M3 Max is best for ML workloads.",
      },
      approve,
    )) as any;

    expect(result.saved).toBe(true);
    expect(result.path).toContain("m3-gpu");
    expect(result.path).toContain("best-for-ml");
    expect(existsSync(result.path)).toBe(true);
    expect(readFileSync(result.path, "utf8")).toContain("M3 Max is best");
  });

  it("creates topic dir under outputs/ if missing", async () => {
    ensureWikiDirs();
    const registry = makeRegistry();
    await registry.dispatch(
      "write_output",
      { topic_slug: "new-topic", query_slug: "q1", content: "answer" },
      approve,
    );
    expect(existsSync(path.join(tmpDir, "outputs", "new-topic"))).toBe(true);
  });
});
