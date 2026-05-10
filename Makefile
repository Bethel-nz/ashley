.PHONY: start core agent ui ui-dev build release reset help
.DEFAULT_GOAL := start

# Root .env is the single source of truth — all targets inherit these vars.
ifneq (,$(wildcard .env))
  include .env
  export
endif

CORE_BIN  = ./target/debug/ashley-core
AGENT_DIR = ./ashley-agent
UI_DIR    = ./ui

## start: run ashley (agent spawns the core daemon automatically)
start:
	cd $(AGENT_DIR) && bun run src/index.ts

## core: build and run just the rust daemon (foreground, for debugging)
core: build
	$(CORE_BIN)

## agent: run just the TS agent (assumes core is already running)
agent:
	cd $(AGENT_DIR) && bun run src/index.ts

## ui: run the web UI (assumes core + agent are already running)
ui:
	cd $(UI_DIR) && bun run index.ts

## ui-dev: run the web UI with portless tunnel + hot reload
ui-dev:
	cd $(UI_DIR) && bun run dev

## build: compile ashley-core
build:
	cargo build --manifest-path ashley-core/Cargo.toml

## release: compile ashley-core optimised
release:
	cargo build --release --manifest-path ashley-core/Cargo.toml

## reset: wipe all ashley data (requires YES confirmation)
reset:
	@printf 'This will permanently delete ~/.ashley. Type YES to continue: '; \
	read ans; \
	if [ "$$ans" = "YES" ]; then \
		echo "Wiping ~/.ashley..."; \
		rm -rf ~/.ashley; \
		echo "Done. Run 'make start' to restart ashley."; \
	else \
		echo "Aborted."; \
	fi

## help: list available targets
help:
	@grep -E '^##' Makefile | sed 's/## /  /'
