#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
//
// Copy the PatternFly 6 CSS this page uses from node_modules into
// dist/vendor/patternfly/, together with any files those stylesheets
// reference (fonts, images), and write SHA256SUMS for review.
//
// Cockpit stopped shipping PatternFly CSS for plugins (deprecated in 221,
// removed in 273), so plugins bring their own copy.
//
// usage: tools/vendor-patternfly.mjs <node_modules/@patternfly/patternfly> <outdir>

import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, normalize, relative, resolve } from "node:path";

const [src, out] = process.argv.slice(2);
if (!src || !out) {
    console.error("usage: vendor-patternfly.mjs <patternfly-package-dir> <outdir>");
    process.exit(2);
}

// Only the components the page uses.
const COMPONENTS = ["Alert", "Button", "Card", "DescriptionList", "Form", "FormControl", "Label", "Tabs"];
const kebab = s => s.replace(/([a-z])([A-Z])/g, "$1-$2").toLowerCase();

const srcRoot = resolve(src);
const outRoot = resolve(out);
const sums = [];
const copied = new Set();

function sha256(path) {
    const hash = createHash("sha256");
    hash.update(readFileSync(path));
    return hash.digest("hex");
}

// Rewrite url(...) references so they still resolve from the output file,
// copying each referenced asset next to it.
function rewriteUrls(css, cssDir, outFile) {
    return css.replace(/url\(\s*(['"]?)([^'")]+)\1\s*\)/g, (match, quote, ref) => {
        if (/^(data:|https?:|#)/.test(ref))
            return match;
        const clean = ref.split(/[?#]/)[0];
        const assetSrc = normalize(join(cssDir, clean));
        if (!assetSrc.startsWith(srcRoot) || !existsSync(assetSrc)) {
            console.warn("warning: missing asset", ref, "in", relative(srcRoot, cssDir));
            return match;
        }
        const assetOut = join(outRoot, relative(srcRoot, assetSrc));
        if (!copied.has(assetOut)) {
            mkdirSync(dirname(assetOut), { recursive: true });
            copyFileSync(assetSrc, assetOut);
            copied.add(assetOut);
        }
        const relPath = relative(dirname(outFile), assetOut).replaceAll("\\", "/");
        return "url(\"" + relPath + ref.slice(clean.length) + "\")";
    });
}

function bundle(files, outName) {
    const outFile = join(outRoot, outName);
    const parts = files.map(rel => {
        const path = join(srcRoot, rel);
        if (!existsSync(path)) {
            console.error("error: not found in PatternFly package:", rel);
            process.exit(1);
        }
        return "/* " + rel + " */\n" + rewriteUrls(readFileSync(path, "utf8"), dirname(path), outFile);
    });
    mkdirSync(outRoot, { recursive: true });
    writeFileSync(outFile, parts.join("\n"));
}

const pkg = JSON.parse(readFileSync(join(srcRoot, "package.json"), "utf8"));
bundle(["patternfly-base.css"], "patternfly-base.css");
bundle(COMPONENTS.map(c => `components/${c}/${kebab(c)}.css`), "components.css");
// Ship PatternFly's licence with the copied files. Use the package's own
// licence file if it has one; otherwise record its declared licence.
const licence = readdirSync(srcRoot).find(f => /^licen[cs]e(\.(md|txt))?$/i.test(f));
if (licence) {
    copyFileSync(join(srcRoot, licence), join(outRoot, "LICENSE.txt"));
} else {
    if (pkg.license !== "MIT") {
        console.error("error: unexpected PatternFly licence:", pkg.license);
        process.exit(1);
    }
    console.warn("note: no licence file in package; files:", readdirSync(srcRoot).join(" "));
    writeFileSync(join(outRoot, "LICENSE.txt"),
                  `@patternfly/patternfly ${pkg.version}\nLicense: MIT (SPDX: ${pkg.license}), as declared in its package.json.\n` +
                  "Full text: https://github.com/patternfly/patternfly/blob/main/LICENSE\n");
}

for (const f of ["patternfly-base.css", "components.css", "LICENSE.txt", ...[...copied].map(p => relative(outRoot, p))].sort())
    sums.push(sha256(join(outRoot, f)) + "  " + f);
writeFileSync(join(outRoot, "SHA256SUMS"), sums.join("\n") + "\n");
writeFileSync(join(outRoot, "VERSION"), pkg.version + "\n");
console.log(`vendored @patternfly/patternfly ${pkg.version}: ${sums.length} files`);
