# SPDX-License-Identifier: GPL-3.0-or-later
#
# cockpit-apcupsd: plain JavaScript Cockpit page (no bundler) plus the
# apcupsd-linev monitor. Layout and test targets follow Cockpit's Starter Kit.

PACKAGE_NAME := apcupsd
RPM_NAME := cockpit-$(PACKAGE_NAME)
VERSION := $(shell T=$$(git describe --tags 2>/dev/null) || T=0.1.0; echo $$T | sed 's/^v//; s/-/./g')
PREFIX ?= /usr/local
SYSCONFDIR ?= /etc
UNITDIR ?= $(PREFIX)/lib/systemd/system
TARFILE := $(RPM_NAME)-$(VERSION).tar.xz
SPEC := $(RPM_NAME).spec
APPSTREAMFILE := org.cockpit_project.$(PACKAGE_NAME).metainfo.xml

PF_DIR := node_modules/@patternfly/patternfly
PF_VERSION = $(shell cat vendor/patternfly/VERSION)
SRC_FILES := index.html manifest.json apcupsd.js apcupsd.css linev-core.js theme.js

# Cockpit's shared test machinery (static-code, testlib), fetched exactly as the
# Starter Kit does. Same pinned commit as starter-kit at the time of writing.
COCKPIT_REPO_FILES = test/common
COCKPIT_REPO_URL = https://github.com/cockpit-project/cockpit.git
COCKPIT_REPO_COMMIT = 741dd5c716d30d677b21202d2a732561473bc758 # 372 + 34 commits
COCKPIT_REPO_STAMP = test/common/static-code
COCKPIT_REPO_TREE = '$(strip $(COCKPIT_REPO_COMMIT))^{tree}'

TAR_ARGS = --sort=name --mtime "@$(shell git show --no-patch --format='%at' 2>/dev/null || echo 0)" \
	--mode=go=rX,u+rw,a-s --numeric-owner --owner=0 --group=0

all: dist

#
# Build
#

# npm is needed only by developers: for the lint tools (codecheck) and to
# refresh the vendored PatternFly copy (vendor). Building and installing the
# page needs only make, because vendor/patternfly/ is committed.
NPM_CHECK = command -v npm >/dev/null || { \
	echo "npm is not installed. It is only needed for 'make $@' (developer task)."; \
	echo "Building and installing need no npm: run 'make' and 'sudo make install'."; exit 1; }

# "ci" installs exactly what package-lock.json records, checking its hashes
node_modules: package.json package-lock.json
	@$(NPM_CHECK)
	npm ci --ignore-scripts --no-audit --no-fund
	@touch $@

# Refresh the committed PatternFly copy from the version pinned in package.json.
vendor: node_modules tools/vendor-patternfly.mjs
	rm -rf vendor/patternfly
	node tools/vendor-patternfly.mjs $(PF_DIR) vendor/patternfly

# CI: the committed copy must be exactly what the pinned version produces.
vendor-check: node_modules tools/vendor-patternfly.mjs
	rm -rf tmp/vendor-check
	node tools/vendor-patternfly.mjs $(PF_DIR) tmp/vendor-check
	diff -r vendor/patternfly tmp/vendor-check
	rm -rf tmp/vendor-check
	@echo "vendor/patternfly matches @patternfly/patternfly $$(cat vendor/patternfly/VERSION)"

# The page itself needs no build: dist/ is src/ plus the committed PatternFly
# copy, whose checksums are verified first.
dist: $(addprefix src/,$(SRC_FILES)) vendor/patternfly/SHA256SUMS
	cd vendor/patternfly && sha256sum --quiet --strict -c SHA256SUMS
	rm -rf dist
	mkdir -p dist/vendor
	cp $(addprefix src/,$(SRC_FILES)) dist/
	cp -r vendor/patternfly dist/vendor/patternfly
	@touch $@

clean:
	rm -rf dist $(SPEC) $(RPM_NAME)-*.tar.xz

#
# Install
#

install: install-cockpit install-linev

# Modes are always set explicitly. Cockpit reads plugin files as the logged-in
# user, so with a hardened umask (CIS: 027) a plain cp would leave them
# unreadable and the page shows "NOT FOUND".
COCKPIT_DIR = $(PREFIX)/share/cockpit/$(PACKAGE_NAME)
COCKPIT_PATHS = $(COCKPIT_DIR) $(PREFIX)/share/metainfo/$(APPSTREAMFILE)
LINEV_PATHS = $(PREFIX)/libexec/apcupsd-linev-monitor $(PREFIX)/libexec/apcupsd-linev-migrate \
	$(UNITDIR)/apcupsd-linev.service \
	$(UNITDIR)/apcupsd-linev-rotate.service $(UNITDIR)/apcupsd-linev-rotate.timer \
	$(PREFIX)/lib/sysusers.d/apcupsd-linev.conf $(PREFIX)/lib/tmpfiles.d/apcupsd-linev.conf

# Give installed files the labels SELinux policy expects (e.g. usr_t for the
# page). Only for a live install; RPM labels its files itself.
RELABEL = if [ -z "$(DESTDIR)" ] && command -v selinuxenabled >/dev/null && selinuxenabled; then \
	    echo "restorecon: $(1)"; restorecon -RF $(1); fi

# no dependency on "dist": the release tarball ships dist/, and rpmbuild has no npm
install-cockpit:
	@test -f dist/index.html || { echo "dist/ is missing: run 'make' first"; exit 1; }
	@# Replace the whole page, so no files from an older version are left behind.
	rm -rf "$(DESTDIR)$(COCKPIT_DIR)"
	cd dist && find . -type d -exec install -d -m 0755 "$(DESTDIR)$(COCKPIT_DIR)/{}" \;
	cd dist && find . -type f -exec install -m 0644 "{}" "$(DESTDIR)$(COCKPIT_DIR)/{}" \;
	install -d -m 0755 $(DESTDIR)$(PREFIX)/share/metainfo
	install -m 0644 $(APPSTREAMFILE) $(DESTDIR)$(PREFIX)/share/metainfo/$(APPSTREAMFILE)
	@$(call RELABEL,$(COCKPIT_PATHS))

install-linev:
	install -d -m 0755 $(DESTDIR)$(PREFIX)/libexec $(DESTDIR)$(UNITDIR) \
		$(DESTDIR)$(PREFIX)/lib/sysusers.d $(DESTDIR)$(PREFIX)/lib/tmpfiles.d \
		$(DESTDIR)$(SYSCONFDIR)/logrotate.d $(DESTDIR)$(SYSCONFDIR)/sysconfig
	install -m 0755 linev/apcupsd-linev-monitor $(DESTDIR)$(PREFIX)/libexec/apcupsd-linev-monitor
	install -m 0755 linev/apcupsd-linev-migrate $(DESTDIR)$(PREFIX)/libexec/apcupsd-linev-migrate
	sed 's|/usr/libexec/|$(PREFIX)/libexec/|; s|/usr/lib/tmpfiles.d/|$(PREFIX)/lib/tmpfiles.d/|' \
		linev/apcupsd-linev.service | install -m 0644 /dev/stdin $(DESTDIR)$(UNITDIR)/apcupsd-linev.service
	install -m 0644 linev/apcupsd-linev-rotate.service $(DESTDIR)$(UNITDIR)/apcupsd-linev-rotate.service
	install -m 0644 linev/apcupsd-linev-rotate.timer $(DESTDIR)$(UNITDIR)/apcupsd-linev-rotate.timer
	install -m 0644 linev/apcupsd-linev.sysusers $(DESTDIR)$(PREFIX)/lib/sysusers.d/apcupsd-linev.conf
	install -m 0644 linev/apcupsd-linev.tmpfiles $(DESTDIR)$(PREFIX)/lib/tmpfiles.d/apcupsd-linev.conf
	@$(call RELABEL,$(LINEV_PATHS))
	@# Live install: create the accounts, then move away files from any earlier
	@# manual install (backed up; services re-enabled as they were).
	@if [ -z "$(DESTDIR)" ]; then \
	    systemd-sysusers $(PREFIX)/lib/sysusers.d/apcupsd-linev.conf && \
	    $(PREFIX)/libexec/apcupsd-linev-migrate; \
	fi
	install -m 0644 linev/apcupsd-linev.logrotate $(DESTDIR)$(SYSCONFDIR)/logrotate.d/apcupsd-linev
	@# Keep an administrator's settings (like RPM's %config(noreplace)).
	@if [ -e "$(DESTDIR)$(SYSCONFDIR)/sysconfig/apcupsd-linev" ]; then \
	    echo "keeping existing $(SYSCONFDIR)/sysconfig/apcupsd-linev (defaults: linev/apcupsd-linev.sysconfig)"; \
	else \
	    install -m 0644 linev/apcupsd-linev.sysconfig $(DESTDIR)$(SYSCONFDIR)/sysconfig/apcupsd-linev; \
	fi
	@$(call RELABEL,$(SYSCONFDIR)/logrotate.d/apcupsd-linev $(SYSCONFDIR)/sysconfig/apcupsd-linev)

# Check modes after installing into a scratch root with a strict umask
install-check:
	test/check-install-modes

# Run the page from this checkout for development (Starter Kit convention)
devel-install: dist
	mkdir -p ~/.local/share/cockpit
	ln -s `pwd`/dist ~/.local/share/cockpit/$(PACKAGE_NAME)

devel-uninstall:
	rm -f ~/.local/share/cockpit/$(PACKAGE_NAME)

#
# Tests
#

$(COCKPIT_REPO_STAMP): Makefile
	@git rev-list --quiet --objects $(COCKPIT_REPO_TREE) -- 2>/dev/null || \
	    git fetch --no-tags --no-write-fetch-head --depth=1 $(COCKPIT_REPO_URL) $(COCKPIT_REPO_COMMIT)
	git archive $(COCKPIT_REPO_TREE) -- $(COCKPIT_REPO_FILES) | tar x
	@touch $@

# Cockpit's static checks: eslint, stylelint, JSON, unsafe CSP, SPDX, ...
codecheck: $(COCKPIT_REPO_STAMP) node_modules
	test/common/static-code
	test/check-manifest-csp

unit-check:
	node --test test/unit/*.test.js

linev-check:
	test/linev/test-migrate.sh
	test/linev/test-monitor.sh
	test/linev/test-events.sh
	test/linev/test-live.sh

shellcheck:
	shellcheck -x linev/apcupsd-linev-monitor test/linev/*.sh test/linev/mock-apcaccess test/check-manifest-csp test/check-install-modes linev/apcupsd-linev-migrate tools/bench-apcaccess.sh

check-local: unit-check linev-check

# Browser integration tests on a Cockpit test VM, as in the Starter Kit.
# Needs KVM; downloads Cockpit's bots and a $(TEST_OS) image on first use.
TEST_OS ?= centos-9-stream
export TEST_OS
VM_IMAGE = $(CURDIR)/test/images/$(TEST_OS)

bots: $(COCKPIT_REPO_STAMP)
	test/common/make-bots

$(VM_IMAGE): export XZ_OPT=-0
$(VM_IMAGE): $(TARFILE) bots test/vm.install
	bots/image-customize --no-network --fresh --build $(TARFILE) \
		--script $(CURDIR)/test/vm.install $(TEST_OS)

vm: $(VM_IMAGE)
	@echo $(VM_IMAGE)

prepare-check: node_modules $(VM_IMAGE) $(COCKPIT_REPO_STAMP)

check: prepare-check
	test/common/run-tests ${RUN_TESTS_OPTIONS}

#
# Release
#

# The spec's %pre gets the sysusers file inlined, so accounts are defined once.
$(SPEC): packaging/$(SPEC).in linev/apcupsd-linev.sysusers vendor/patternfly/VERSION
	awk -v f=linev/apcupsd-linev.sysusers \
		'/^@SYSUSERS@$$/ { while ((getline l < f) > 0) print l; next } { gsub(/%\{VERSION\}/, "$(VERSION)"); gsub(/%\{PF_VERSION\}/, "$(PF_VERSION)") } 1' \
		$< > $@

dist-tar: $(TARFILE)
$(TARFILE): dist $(SPEC)
	tar --xz $(TAR_ARGS) -cf $@ --transform 's,^,$(RPM_NAME)/,' \
		--exclude '*.tar.xz' --exclude node_modules --exclude test/common \
		$$(git ls-files) $(SPEC) dist/

srpm: $(TARFILE) $(SPEC)
	rpmbuild -bs --define "_sourcedir `pwd`" --define "_srcrpmdir `pwd`" $(SPEC)

rpm: $(TARFILE) $(SPEC)
	rpmbuild -bb --define "_sourcedir `pwd`" --define "_rpmdir `pwd`" --define "_builddir `pwd`/tmp/build" $(SPEC)

print-version:
	@echo "$(VERSION)"

.PHONY: vendor vendor-check all clean install install-cockpit install-linev install-check devel-install devel-uninstall \
	bots vm prepare-check codecheck unit-check linev-check shellcheck check-local check dist-tar srpm rpm print-version
