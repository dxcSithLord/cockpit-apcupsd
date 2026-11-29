// SPDX-License-Identifier: GPL-3.0-or-later
//
// ESLint 10 flat config.
//
// Based on Cockpit Starter Kit's .eslintrc.json, which extends
// "eslint:recommended" and "standard" (eslint-config-standard). That package
// only supports ESLint 8, which is end-of-life, so its style rules that matter
// here are listed below using @stylistic/eslint-plugin (the maintained home of
// ESLint's formatting rules). The Starter Kit's own rule settings are kept.

import js from "@eslint/js";
import stylistic from "@stylistic/eslint-plugin";
import globals from "globals";

export default [
    {
        ignores: ["node_modules/", "dist/", "vendor/", "test/common/", "bots/", "tmp/"],
    },

    js.configs.recommended,

    {
        files: ["**/*.js", "**/*.mjs"],
        languageOptions: {
            ecmaVersion: 2022,
            sourceType: "module",
            globals: { ...globals.browser, cockpit: "readonly" },
        },
        plugins: { "@stylistic": stylistic },
        rules: {
            // --- as in the Starter Kit's .eslintrc.json ---
            "@stylistic/indent": ["error", 4, {
                ObjectExpression: "first",
                CallExpression: { arguments: "first" },
                MemberExpression: 2,
            }],
            "@stylistic/newline-per-chained-call": ["error", { ignoreChainWithDepth: 2 }],
            "@stylistic/lines-between-class-members": ["error", "always", { exceptAfterSingleLine: true }],
            "@stylistic/semi": ["error", "always", { omitLastInOneLineBlock: true }],
            "no-var": "error",
            "prefer-promise-reject-errors": ["error", { allowEmptyReject: true }],

            // --- the core of "standard" (formatting) ---
            "@stylistic/arrow-spacing": "error",
            "@stylistic/block-spacing": "error",
            "@stylistic/brace-style": ["error", "1tbs", { allowSingleLine: true }],
            "@stylistic/comma-spacing": "error",
            "@stylistic/comma-style": "error",
            "@stylistic/eol-last": "error",
            "@stylistic/function-call-spacing": "error",
            "@stylistic/keyword-spacing": "error",
            "@stylistic/no-multi-spaces": ["error", { ignoreEOLComments: true }],
            "@stylistic/no-multiple-empty-lines": ["error", { max: 1, maxEOF: 0 }],
            "@stylistic/no-trailing-spaces": "error",
            "@stylistic/object-curly-spacing": ["error", "always"],
            "@stylistic/padded-blocks": ["error", "never"],
            "@stylistic/space-before-blocks": "error",
            "@stylistic/space-in-parens": "error",
            "@stylistic/space-infix-ops": "error",
            "@stylistic/space-unary-ops": "error",
            "@stylistic/spaced-comment": ["error", "always"],
            "@stylistic/template-curly-spacing": "error",

            // --- the core of "standard" (correctness and safety) ---
            eqeqeq: ["error", "always", { null: "ignore" }],
            "no-eval": "error",
            "no-implied-eval": "error",
            "no-new-func": "error",
            "no-new-wrappers": "error",
            "no-throw-literal": "error",
            "no-useless-return": "error",
            "prefer-const": ["error", { destructuring: "all" }],
            "no-unused-vars": ["error", { args: "none" }],
            "no-use-before-define": ["error", { functions: false, classes: false, variables: false }],
        },
    },

    // theme.js is a classic script (loaded before the ES modules)
    {
        files: ["src/theme.js"],
        languageOptions: { sourceType: "script" },
    },

    // Node.js scripts and tests
    {
        files: ["eslint.config.js", "test/**/*.js", "test/**/*.mjs", "tools/**/*.mjs"],
        languageOptions: { globals: { ...globals.node } },
    },
];
