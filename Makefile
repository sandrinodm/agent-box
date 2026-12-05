SCRIPTC = ./node_modules/.bin/scriptc
PREFIX ?= /usr/local
BINDIR ?= $(PREFIX)/bin
SOURCES = $(shell find apps packages -name node_modules -prune -o -type f \( -name '*.ts' -o -name '*.sh' -o -name 'package.json' \) -print)
EMBEDDED_SOURCES = scripts/build-embedded.mjs skills/abx/SKILL.md \
	$(shell find packages/guest/src packages/guest/scripts packages/images/src/scripts packages/git/src/scripts -type f \( -name '*.ts' -o -name '*.sh' -o -name '*.json' \) ! -path '*/generated/*' ! -name '*.test.ts' -print) \
	packages/agent-codex/src/codex-rpc-client.ts \
	packages/agent-codex/src/codex-rpc.script.ts
GENERATED_SCRIPTS = \
	packages/guest/src/generated/bundle.gen.ts \
	packages/guest/src/generated/session.gen.ts \
	packages/agent-codex/src/generated/codex-rpc.gen.ts \
	packages/images/src/generated/scripts.gen.ts \
	packages/git/src/generated/scripts.gen.ts \
	apps/cli/src/generated/skill.gen.ts
HOST_OS := $(shell uname -s | tr '[:upper:]' '[:lower:]')
HOST_ARCH := $(shell uname -m)
NATIVE_BUILD := build/$(HOST_OS)-$(HOST_ARCH)
NATIVE_OBJECTS := $(addprefix $(NATIVE_BUILD)/,host.o wizard.o progress.o)
NATIVE_CFLAGS := -std=c11 -Wall -Wextra -Werror -Os
FFI := $(NATIVE_BUILD)/ffi.json

ifeq ($(HOST_OS),linux)
NATIVE_THREAD_FLAGS = -pthread
SCRIPTC_LINKER ?= clang
SCRIPTC_ENV = SCRIPTC_LINKER="$(SCRIPTC_LINKER)"
HOST_TEST_LDFLAGS = -Wl,--wrap=close_range,--wrap=setsid
endif

SCRIPTS_STAMP := build/.scripts-stamp

.PHONY: all clean install force-publish scripts test-native test-native-pty
all: build/abx

scripts: $(SCRIPTS_STAMP)

$(SCRIPTS_STAMP): $(EMBEDDED_SOURCES)
	mkdir -p $(@D)
	node scripts/build-embedded.mjs
	touch $@

.DELETE_ON_ERROR:

# The public path must follow the active target even if the other binary is newer.
build/abx: $(NATIVE_BUILD)/abx force-publish
	@if ! test -x "$@" || ! cmp -s "$<" "$@"; then \
		tmp=$$(mktemp "$@.XXXXXXXX") && \
		trap 'rm -f "$$tmp"' 0 && \
		install -m 0755 "$<" "$$tmp" && mv -f "$$tmp" "$@"; \
	fi

force-publish:

$(NATIVE_BUILD)/abx: $(SCRIPTS_STAMP) $(SOURCES) $(FFI) $(NATIVE_OBJECTS) Makefile package.json pnpm-lock.yaml
	$(SCRIPTC_ENV) $(SCRIPTC) build apps/cli/src/native-main.ts --ffi $(FFI) --no-keep-llvm -o $@

$(FFI): apps/cli/native/ffi.json
	mkdir -p $(@D)
	cp $< $@

$(NATIVE_BUILD)/%.o: apps/cli/native/%.c Makefile
	mkdir -p $(@D)
	$(CC) $(NATIVE_CFLAGS) $(NATIVE_THREAD_FLAGS) -c $< -o $@

clean:
	rm -rf build .scriptc

install: build/abx
	install -d "$(BINDIR)"
	install -m 0755 build/abx "$(BINDIR)/abx"

test-native: $(NATIVE_BUILD)/host-test
	python3 apps/cli/e2e/native/host-test.py $<

$(NATIVE_BUILD)/host-test: apps/cli/e2e/native/host-test.c $(NATIVE_BUILD)/host.o
	$(CC) $(NATIVE_CFLAGS) -pthread $^ $(HOST_TEST_LDFLAGS) -o $@

test-native-pty: $(NATIVE_BUILD)/terminal-probe
	python3 apps/cli/e2e/native/terminal-test.py $<

$(NATIVE_BUILD)/terminal-ffi.json: $(FFI) Makefile
	node -e 'const ffi = require("./$(FFI)"); ffi.functions = ffi.functions.filter(({ symbol }) => /^abx_(wizard|progress)_/.test(symbol)); console.log(JSON.stringify(ffi));' > $@

$(NATIVE_BUILD)/terminal-probe: apps/cli/e2e/native/terminal-probe.ts $(NATIVE_BUILD)/terminal-ffi.json $(NATIVE_OBJECTS) Makefile
	$(SCRIPTC_ENV) $(SCRIPTC) build $< --ffi $(NATIVE_BUILD)/terminal-ffi.json --no-keep-llvm -o $@
