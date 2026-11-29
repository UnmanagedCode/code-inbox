# Setup and start a code-inbox hub. Variables and defaults: `make help`.
.DEFAULT_GOAL := help

# Empty means "leave the flag out", so hub.js stays the only source of the defaults (loopback, HUB_DEFAULT_PORT).
HUB_HOST ?=
HUB_PORT ?=
HUB_FLAGS = $(if $(HUB_HOST),--host '$(HUB_HOST)') $(if $(HUB_PORT),--port '$(HUB_PORT)')

.PHONY: help setup hub install test

help: ## Show targets, variables and hub.js's own options
	@echo 'Targets:'
	@grep -E '^[a-z]+:.*## ' $(MAKEFILE_LIST) | awk -F':.*## ' '{ printf "  %-8s %s\n", $$1, $$2 }'
	@echo ''
	@echo 'Variables (command line or environment; empty = hub.js default):'
	@echo '  HUB_HOST  -> --host'
	@echo '  HUB_PORT  -> --port'
	@echo ''
	@if command -v node >/dev/null 2>&1; then node hub.js --help; else echo 'node not found: see `make setup`'; fi

setup: ## Check this machine can run a hub (Node per package.json engines); installs nothing
	@command -v node >/dev/null 2>&1 || { echo 'node not found: code-inbox needs the Node version in package.json engines.node' >&2; exit 1; }
	@node -e 'var e=require("./package.json").engines.node,n=parseInt(e.slice(2),10);if(e.slice(0,2)!==">="||String(n)!==e.slice(2)){console.error("unsupported engines.node form: "+e);process.exit(1)}var v=process.versions.node;if(parseInt(v,10)<n){console.error("code-inbox needs Node >="+n+", found v"+v);process.exit(1)}console.log("Node v"+v+" OK; the hub needs nothing else: run `make hub`")'

hub: setup ## Start a hub in the foreground (HUB_HOST, HUB_PORT; loopback unless HUB_HOST is set)
	@exec node hub.js $(HUB_FLAGS)

install: ## npm install: dev tools + UI build (cc installs and development; not needed for a hub)
	npm install

test: ## npm test (after make install)
	npm test
