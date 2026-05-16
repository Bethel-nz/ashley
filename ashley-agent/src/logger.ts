// File-tee logger. Wraps console.{log,error,warn,info,debug} so every line
// that goes to OpenTUI's overlay also lands in a text file with ISO timestamps.
//
// Why tee (not replace)? OpenTUI's console overlay is the in-session debug UI
// (toggle with backtick). The file is the post-session forensic record. Both
// surfaces get every line. Each is useful — the overlay for "what's happening
// right now," the file for "what happened 20 minutes ago" or "tail -f from
// another terminal while I work."
//
// Usage (in run-tui.tsx, AFTER createCliRenderer so OpenTUI patches first):
//
//   import { attachFileLogger, defaultLogPath } from "../logger";
//   const logFile = process.env.ASHLEY_LOG_FILE ?? defaultLogPath();
//   attachFileLogger(logFile);
//   console.log(`[ashley] log file: ${logFile}`);
//
// To watch live from another terminal:
//   tail -f ~/.ashley/logs/agent-2026-05-10.log

import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { format } from "node:util";

export interface FileLoggerHandle {
	/** Resolved absolute path of the active log file. */
	path: string;
	/** Restore the original console methods. Useful for tests. */
	detach(): void;
}

/** Returns `~/.ashley/logs/agent-YYYY-MM-DD.log` for today (host-local date). */
export function defaultLogPath(): string {
	const home = process.env.HOME ?? "/tmp";
	const date = new Date().toISOString().slice(0, 10); // YYYY-MM-DD (UTC)
	return `${home}/.ashley/logs/agent-${date}.log`;
}

/**
 * Tee console.{log,error,warn,info,debug} to a file. Wrapper preserves whatever
 * was already patched on console (OpenTUI's overlay capture) by delegating to
 * the bound originals after writing the file line. Call this AFTER
 * `createCliRenderer` so OpenTUI's patching runs first.
 */
export function attachFileLogger(filePath: string): FileLoggerHandle {
	try {
		mkdirSync(dirname(filePath), { recursive: true });
	} catch {
		// If we can't create the directory, fall through and let the first
		// appendFileSync surface the error to stderr — better than silently
		// dropping logs.
	}

	const original = {
		log: console.log.bind(console),
		error: console.error.bind(console),
		warn: console.warn.bind(console),
		info: console.info.bind(console),
		debug: console.debug.bind(console),
	};

	function write(level: string, args: unknown[]) {
		try {
			const line = `[${new Date().toISOString()}] [${level}] ${format(...args)}\n`;
			appendFileSync(filePath, line);
		} catch {
			// Logging failures must never break the app. Drop the line.
		}
	}

	console.log = (...args: unknown[]) => {
		write("LOG", args);
		original.log(...args);
	};
	console.error = (...args: unknown[]) => {
		write("ERR", args);
		original.error(...args);
	};
	console.warn = (...args: unknown[]) => {
		write("WRN", args);
		original.warn(...args);
	};
	console.info = (...args: unknown[]) => {
		write("INF", args);
		original.info(...args);
	};
	console.debug = (...args: unknown[]) => {
		write("DBG", args);
		original.debug(...args);
	};

	return {
		path: filePath,
		detach() {
			console.log = original.log;
			console.error = original.error;
			console.warn = original.warn;
			console.info = original.info;
			console.debug = original.debug;
		},
	};
}
