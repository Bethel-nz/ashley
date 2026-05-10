import { runCli } from "./cli";
import { runAgentHttpServer } from "./server";

async function main() {
	if (process.env.ASHLEY_AGENT_MODE === "server") {
		await runAgentHttpServer();
		return;
	}

	if (process.env.ASHLEY_AGENT_MODE === "tui") {
		const { runTui } = await import("./tui/run-tui");
		await runTui();
		return;
	}

	await runCli({
		enableHttp: process.env.ASHLEY_AGENT_HTTP === "true",
	});
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});
