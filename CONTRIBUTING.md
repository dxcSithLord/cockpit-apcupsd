# Contributing

Thanks for helping. Issues and pull requests are welcome.

## Ground rules

- Keep changes small and focused; simplicity and readability come first.
- Every source file starts with an `SPDX-License-Identifier` line
  (`GPL-3.0-or-later` for new files).
- No shell in `cockpit.spawn()` calls, no `innerHTML`, no `unsafe-*` in the content
  security policy. Validate anything read from the system before using it.
- Mark user-visible strings for translation with `_("...")` (double quotes).
- Update [ARCHITECTURE.md](ARCHITECTURE.md) when behaviour or structure changes.

## Before opening a pull request

```bash
make codecheck      # Cockpit static-code (eslint, stylelint, ruff, ...)
make unit-check
make linev-check
make shellcheck
```

CI runs the same checks. Browser integration tests (`make check`) need a machine with
KVM; run them if you change the page's behaviour.

## Code style

JavaScript follows `eslint.config.js` (ESLint 10, flat config). It keeps the rule
settings of Cockpit's Starter Kit (4-space indent, semicolons) and the core of the
`standard` style, expressed with `@stylistic/eslint-plugin`, because
`eslint-config-standard` only supports the end-of-life ESLint 8. CSS follows
`stylelint-config-standard` with Cockpit's relaxations. Python tests follow
Cockpit's ruff settings in `pyproject.toml`.
