# Setup and start a code-inbox hub. Variables and defaults: `make help`.
.DEFAULT_GOAL := help

# Empty means "leave the flag out", so hub.js stays the only source of the defaults (loopback, HUB_DEFAULT_PORT).
HUB_HOST ?=
HUB_PORT ?=
HUB_PROTO ?=
HUB_FLAGS = $(if $(HUB_HOST),--host '$(HUB_HOST)') $(if $(HUB_PORT),--port '$(HUB_PORT)') $(if $(HUB_PROTO),--proto '$(HUB_PROTO)')

# The Python hub (hub-py/): its venv holds the only third-party dependency (`cryptography`, from hub-py/pyproject.toml).
PYTHON ?= python3
HUB_PY_VENV = hub-py/.venv

.PHONY: help setup hub install test setup-py hub-py test-py

help: ## Show targets, variables and hub.js's own options
	@echo 'Targets:'
	@grep -E '^[a-z-]+:.*## ' $(MAKEFILE_LIST) | awk -F':.*## ' '{ printf "  %-9s %s\n", $$1, $$2 }'
	@echo ''
	@echo 'Variables (command line or environment; empty = hub.js default):'
	@echo '  HUB_HOST  -> --host'
	@echo '  HUB_PORT  -> --port'
	@echo '  HUB_PROTO -> --proto (tcp or ws: ws for a tunnel to front)'
	@echo ''
	@if command -v node >/dev/null 2>&1; then node hub.js --help; else echo 'node not found: see `make setup`'; fi

setup: ## Check this machine can run a hub (Node per package.json engines); installs nothing
	@command -v node >/dev/null 2>&1 || { echo 'node not found: code-inbox needs the Node version in package.json engines.node' >&2; exit 1; }
	@node -e 'var e=require("./package.json").engines.node,n=parseInt(e.slice(2),10);if(e.slice(0,2)!==">="||String(n)!==e.slice(2)){console.error("unsupported engines.node form: "+e);process.exit(1)}var v=process.versions.node;if(parseInt(v,10)<n){console.error("code-inbox needs Node >="+n+", found v"+v);process.exit(1)}console.log("Node v"+v+" OK; the hub needs nothing else: run `make hub`")'

hub: setup ## Start a hub in the foreground (HUB_HOST, HUB_PORT, HUB_PROTO; loopback unless HUB_HOST is set)
	@exec node hub.js $(HUB_FLAGS)

install: ## npm install: dev tools + UI build (cc installs and development; not needed for a hub)
	npm install

test: ## npm test (after make install)
	npm test

setup-py: ## Create hub-py/.venv and install the Python hub into it (needs python3 with venv, and network for pip)
	@command -v $(PYTHON) >/dev/null 2>&1 || { echo '$(PYTHON) not found: the Python hub needs the Python version in hub-py/pyproject.toml (requires-python)' >&2; exit 1; }
	@$(PYTHON) -c 'import re,sys;m=re.search(r"requires-python\s*=\s*\"(?:>=)(\d+)\.(\d+)\"",open("hub-py/pyproject.toml").read());m or sys.exit("unsupported requires-python form in hub-py/pyproject.toml");n=(int(m[1]),int(m[2]));sys.version_info[:2]>=n or sys.exit("the Python hub needs Python >=%d.%d, found %d.%d (set PYTHON=)"%(n+sys.version_info[:2]))'
	@test -x $(HUB_PY_VENV)/bin/python || $(PYTHON) -m venv $(HUB_PY_VENV) || { echo "could not create $(HUB_PY_VENV): install your distro's venv package (Debian/Ubuntu: python3-venv)" >&2; rm -rf $(HUB_PY_VENV); exit 1; }
	$(HUB_PY_VENV)/bin/pip install -e hub-py

hub-py: ## Start the Python hub in the foreground (same HUB_HOST, HUB_PORT, HUB_PROTO; needs make setup-py)
	@test -x $(HUB_PY_VENV)/bin/python || { echo 'no $(HUB_PY_VENV): run make setup-py' >&2; exit 1; }
	@exec $(HUB_PY_VENV)/bin/python -m code_inbox_hub $(HUB_FLAGS)

test-py: ## Python hub tests: its unit tests, then the Node suites that run it (fails, never skips, without setup-py)
	@test -x $(HUB_PY_VENV)/bin/python || { echo 'no $(HUB_PY_VENV): run make setup-py' >&2; exit 1; }
	$(HUB_PY_VENV)/bin/python -m unittest discover -s hub-py/tests
	CODE_INBOX_REQUIRE_PYHUB=1 node --test tests/hub.test.mjs tests/hubWs.test.mjs tests/vectors.test.mjs tests/pyhubCli.test.mjs tests/hubFilePy.test.mjs tests/makefilePy.test.mjs
