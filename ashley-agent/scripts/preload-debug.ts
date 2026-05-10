// Preload wrapper — logs to a sentinel file so we can verify the bunfig.toml
// preload actually fired. Delete this file (and the bunfig entry that
// references it) once we confirm the OpenTUI Solid transform is loading.
import { writeFileSync } from "node:fs";
import { join } from "node:path";

const scriptDir = new URL(".", import.meta.url).pathname;

writeFileSync(
  "/tmp/ashley-preload.log",
  `[${new Date().toISOString()}] preload ran from cwd=${process.cwd()} scriptDir=${scriptDir}\n`,
  { flag: "a" },
);

// Use an absolute path to the solid preload to ensure it's found regardless of CWD.
const solidPreloadPath = join(scriptDir, "../node_modules/@opentui/solid/scripts/preload.ts");
await import(solidPreloadPath);
