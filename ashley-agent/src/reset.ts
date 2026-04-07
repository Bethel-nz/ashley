//
// Wipe all Ashley persistent data: Aurora DB, Memvid store, SQLite files DB,
// edit backups, and the worker queue. Run with: bun run reset

import { rmSync, existsSync } from "node:fs";
import readline from "node:readline";

const dataDir = process.env.ASHLEY_DATA_DIR
  ?? `${process.env.HOME}/.ashley`;

if (!existsSync(dataDir)) {
  console.log(`Nothing to clear — ${dataDir} does not exist.`);
  process.exit(0);
}

const rl = readline.createInterface({ input: process.stdin, output: process.stdout });

rl.question(
  `This will permanently delete everything in ${dataDir}.\nType YES to confirm: `,
  (answer) => {
    rl.close();
    if (answer.trim() !== "YES") {
      console.log("Aborted.");
      process.exit(0);
    }

    rmSync(dataDir, { recursive: true, force: true });
    console.log(`Cleared ${dataDir}`);
  },
);
