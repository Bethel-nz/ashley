// Skill slot: Ashley writes scripts to ~/.ashley/extensions/ and runs them later.
// Capabilities are remembered as facts so she knows what she can do.
//
// Supports two shapes:
//   Single file: ~/.ashley/extensions/csv_reader.ts
//   Folder:      ~/.ashley/extensions/csv_reader/index.ts  (multi-file with imports)

import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import type { AshleyBridge } from "../bridge";
import type { ToolRegistry } from "./registry";

const EXT_DIR = path.join(
  process.env.ASHLEY_DATA_DIR ?? path.join(os.homedir(), ".ashley"),
  "extensions",
);

function ensureExtDir() {
  if (!fs.existsSync(EXT_DIR)) {
    fs.mkdirSync(EXT_DIR, { recursive: true });
  }
}

/** Resolve an extension name to its entry point. */
function resolveExtension(name: string): { type: "file" | "folder"; entry: string; cwd: string } | null {
  ensureExtDir();
  const clean = name.replace(/[^a-zA-Z0-9_-]/g, "");
  const filePath = path.join(EXT_DIR, `${clean}.ts`);
  const folderPath = path.join(EXT_DIR, clean);

  // Prefer single file
  if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
    return { type: "file", entry: filePath, cwd: EXT_DIR };
  }

  // Then check folder
  if (fs.existsSync(folderPath) && fs.statSync(folderPath).isDirectory()) {
    const candidates = ["index.ts", "main.ts"];
    for (const c of candidates) {
      const p = path.join(folderPath, c);
      if (fs.existsSync(p)) return { type: "folder", entry: p, cwd: folderPath };
    }
    // Check package.json main field
    const pkgPath = path.join(folderPath, "package.json");
    if (fs.existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf-8"));
        if (pkg.main) {
          const mainPath = path.join(folderPath, pkg.main);
          if (fs.existsSync(mainPath)) {
            return { type: "folder", entry: mainPath, cwd: folderPath };
          }
        }
      } catch { /* ignore bad package.json */ }
    }
  }

  return null;
}

/** Security: ensure resolved path stays inside EXT_DIR. */
function isInsideExtDir(p: string): boolean {
  const real = fs.existsSync(p) ? fs.realpathSync(p) : p;
  const realExt = fs.realpathSync(EXT_DIR);
  return real.startsWith(realExt + path.sep) || real === realExt;
}

export function registerExtensionTools(
  registry: ToolRegistry,
  bridge: AshleyBridge,
): void {
  registry.register({
    name: "run_extension",
    description:
      "Run a saved extension from Ashley's extensions directory. " +
      "Extensions can be a single .ts file or a folder with multiple files. " +
      "Pass args as a JSON object — the extension receives them via process.argv[2]. " +
      "If the extension doesn't exist, Ashley should write it first using save_extension.",
    input_schema: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description: "Extension name (the .ts file or folder name, without .ts if single file)",
        },
        args: {
          type: "object",
          description: "Arguments to pass to the extension script",
        },
      },
      required: ["name"],
    },
    requiresApproval: false,
    execute: async (input) => {
      const name = (input.name as string).replace(/[^a-zA-Z0-9_-]/g, "");
      const ext = resolveExtension(name);

      if (!ext) {
        return { error: `Extension '${name}' not found. Use save_extension to create it.` };
      }

      if (!isInsideExtDir(ext.entry)) {
        return { error: "Security violation: extension path escaped extensions directory." };
      }

      try {
        const argsJson = JSON.stringify(input.args ?? {});
        const proc = Bun.spawn(["bun", "run", ext.entry, argsJson], {
          cwd: ext.cwd,
        });
        const exitCode = await proc.exited;
        const stdout = new TextDecoder().decode(await proc.stdout);
        const stderr = new TextDecoder().decode(await proc.stderr);

        if (exitCode !== 0) {
          return {
            error: `Extension exited with code ${exitCode}`,
            stderr: stderr.slice(0, 500),
            stdout: stdout.slice(0, 500),
          };
        }
        return { result: stdout.trim(), exit_code: exitCode };
      } catch (e: any) {
        return { error: e.message ?? String(e) };
      }
    },
  });

  registry.register({
    name: "list_extensions",
    description:
      "List all saved extensions Ashley has written. Returns name, description, and type ('file' or 'folder') for each.",
    input_schema: { type: "object", properties: {} },
    requiresApproval: false,
    execute: async () => {
      ensureExtDir();
      const entries = fs.readdirSync(EXT_DIR);
      const extensions: Array<{ name: string; description: string; type: string }> = [];

      for (const entry of entries) {
        const fullPath = path.join(EXT_DIR, entry);
        const stat = fs.statSync(fullPath);

        if (stat.isFile() && entry.endsWith(".ts")) {
          const name = entry.slice(0, -3);
          const content = fs.readFileSync(fullPath, "utf-8");
          const descMatch = content.match(/@description\s+(.+)/);
          extensions.push({
            name,
            description: descMatch?.[1] ?? "(no description)",
            type: "file",
          });
        } else if (stat.isDirectory()) {
          const name = entry;
          // Try to read description from index.ts or main.ts
          let desc = "(no description)";
          for (const candidate of ["index.ts", "main.ts"]) {
            const candidatePath = path.join(fullPath, candidate);
            if (fs.existsSync(candidatePath)) {
              const content = fs.readFileSync(candidatePath, "utf-8");
              const descMatch = content.match(/@description\s+(.+)/);
              if (descMatch) desc = descMatch[1];
              break;
            }
          }
          extensions.push({ name, description: desc, type: "folder" });
        }
      }

      return { extensions };
    },
  });

  registry.register({
    name: "save_extension",
    description:
      "Write a new extension and remember it as a capability. " +
      "Use this when Ashley encounters a task she'll need to do again.\n" +
      "Single file: pass 'code'. Folder: pass 'files' as an object mapping relative paths to content.\n" +
      "Examples:\n" +
      "  Single: save_extension({ name: 'csv_reader', description: '...', code: '...' })\n" +
      "  Folder: save_extension({ name: 'csv_toolkit', description: '...', files: { 'index.ts': '...', 'parser.ts': '...' } })\n" +
      "NEVER use this to modify Ashley's own source code — only user-facing utilities.",
    input_schema: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description: "Extension name (snake_case, no spaces)",
        },
        description: {
          type: "string",
          description: "What this extension does, in one sentence",
        },
        code: {
          type: "string",
          description: "Full TypeScript source code (for single-file extensions)",
        },
        files: {
          type: "object",
          description: "Map of relative path -> content (for multi-file folder extensions)",
          additionalProperties: { type: "string" },
        },
      },
      required: ["name", "description"],
    },
    requiresApproval: true,
    execute: async (input) => {
      ensureExtDir();
      const name = (input.name as string).replace(/[^a-zA-Z0-9_-]/g, "");
      const description = input.description as string;
      const code = input.code as string | undefined;
      const files = input.files as Record<string, string> | undefined;

      if (!code && !files) {
        return { error: "Must provide either 'code' (single file) or 'files' (folder extension)." };
      }

      // Safety: block self-modification paths in all content
      const allContent = code ?? Object.values(files ?? {}).join("\n");
      const lowerCode = allContent.toLowerCase();
      if (
        lowerCode.includes("ashley-agent") ||
        lowerCode.includes("ashley-core") ||
        lowerCode.includes("loop.ts") ||
        lowerCode.includes("registry.ts")
      ) {
        return {
          error:
            "Security policy: extensions cannot reference or modify Ashley's own source code.",
        };
      }

      let savedPath: string;

      if (code) {
        // Single file
        const scriptPath = path.join(EXT_DIR, `${name}.ts`);
        const codeWithHeader =
          `// @description ${description}\n` +
          `// Extension: ${name}\n` +
          `// Saved: ${new Date().toISOString()}\n\n` +
          `${code}`;
        fs.writeFileSync(scriptPath, codeWithHeader);
        savedPath = scriptPath;
      } else {
        // Multi-file folder
        const folderPath = path.join(EXT_DIR, name);
        if (!fs.existsSync(folderPath)) {
          fs.mkdirSync(folderPath, { recursive: true });
        }
        for (const [relPath, content] of Object.entries(files!)) {
          const safePath = path.join(folderPath, relPath.replace(/\.\.\/|\\/g, ""));
          if (!isInsideExtDir(safePath)) {
            return { error: `Security violation: file path '${relPath}' escapes extensions directory.` };
          }
          const dir = path.dirname(safePath);
          if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
          fs.writeFileSync(safePath, content);
        }
        savedPath = folderPath;
      }

      // Store capability memory in Aurora
      const capabilityKey = `capability:extension_${name}`;
      const capabilityValue = {
        name,
        description,
        type: code ? "file" : "folder",
        usage: `run_extension({ name: "${name}", args: { ... } })`,
        created_at: new Date().toISOString(),
      };

      await bridge.send({
        op: "upsert_fact",
        key: capabilityKey,
        value: capabilityValue,
      });

      return {
        saved: true,
        path: savedPath,
        type: code ? "file" : "folder",
        capability_key: capabilityKey,
      };
    },
  });
}
