/*
 * Follow Cockpit's light/dark theme setting.
 *
 * Adapted from cockpit pkg/lib/cockpit-dark-theme.ts
 * Copyright (C) 2022 Red Hat, Inc.
 * SPDX-License-Identifier: LGPL-2.1-or-later
 *
 * Plain-JavaScript port so this page needs no build step. Behaviour is the
 * same: honour the shell's "shell:style" setting (light, dark or auto), and
 * in "auto" follow the browser's prefers-color-scheme.
 */
(function () {
    "use strict";

    function setDarkMode(explicitStyle) {
        let style = explicitStyle;
        if (!style) {
            try {
                style = window.localStorage.getItem("shell:style");
            } catch {
                style = null; // storage can be unavailable; fall back to auto
            }
        }
        style = style || "auto";
        const prefersDark = window.matchMedia?.("(prefers-color-scheme: dark)").matches;
        const dark = style === "dark" || (style === "auto" && prefersDark);
        document.documentElement.classList.toggle("pf-v6-theme-dark", dark);
    }

    window.addEventListener("storage", event => {
        if (event.key === "shell:style")
            setDarkMode();
    });

    // The shell's theme switcher sends this event to its frames.
    window.addEventListener("cockpit-style", event => {
        if (event instanceof CustomEvent)
            setDarkMode(event.detail?.style);
    });

    window.matchMedia?.("(prefers-color-scheme: dark)").addEventListener("change", () => setDarkMode());

    setDarkMode();
}());
