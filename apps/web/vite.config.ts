import { defineConfig } from "vitest/config";

import { contentSecurityPolicy, firmwareDropCheck, rawFirmwareFiles } from "./vite.plugins.ts";

/** Where the firmware build drops `manifest.json` and the payload it names. */
const firmwareFolder = new URL("./public/firmware/", import.meta.url);

export default defineConfig({
  // Relative asset URLs: the built site works from a domain root and from any
  // sub-path alike, and `firmware/manifest.json` is resolved next to the page.
  base: "./",
  // One real HTML page. Unknown paths (for example a firmware payload that has
  // not been published) must be a 404, not a copy of index.html.
  appType: "mpa",
  plugins: [firmwareDropCheck(firmwareFolder), rawFirmwareFiles(firmwareFolder), contentSecurityPolicy()],
  build: {
    target: "es2022",
  },
  test: {
    environment: "node",
    include: ["src/**/*.test.ts"],
    restoreMocks: true,
  },
});
