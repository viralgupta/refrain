/**
 * What this site adds to Vite: a Content-Security-Policy for the built page,
 * a check of the firmware drop, and byte-exact serving of that drop by the
 * local servers. See `vite.config.ts`.
 */
import { createReadStream } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import type { Connect, Logger, Plugin } from "vite";

import { checkFirmwareDrop } from "./src/installer/bundle-check.ts";
import type { ReadFirmwareFile } from "./src/installer/bundle-check.ts";

/**
 * Content-Security-Policy for the production build.
 *
 * The page never needs anything that is not served from its own origin: no
 * CDN fonts, no analytics, no third-party scripts. Baking that into the HTML
 * makes it hold on any static host, with or without custom response headers.
 * (`data:` images are only the CSS grain texture.)
 *
 * It is applied to builds only: the dev server injects inline styles and a
 * WebSocket for hot reloading, which this policy would rightly block.
 */
const CONTENT_SECURITY_POLICY = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "font-src 'self'",
  "connect-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
].join("; ");

const CHARSET_META = '<meta charset="utf-8" />';

export function contentSecurityPolicy(): Plugin {
  return {
    name: "refrain:content-security-policy",
    apply: "build",
    transformIndexHtml(html) {
      // Right after the charset declaration (which must come first), and
      // before anything the policy is meant to govern.
      if (!html.includes(CHARSET_META)) {
        throw new Error(`index.html must contain ${CHARSET_META}: the Content-Security-Policy is placed after it.`);
      }
      const policy = `<meta http-equiv="Content-Security-Policy" content="${CONTENT_SECURITY_POLICY}" />`;
      return html.replace(CHARSET_META, `${CHARSET_META}\n    ${policy}`);
    },
  };
}

/**
 * Checks the firmware folder the way the installer will check it in the
 * browser. A payload that does not match its manifest fails a production
 * build, because that site would show a verification error to every visitor.
 * No bundle at all is fine: the page then says so and keeps the installer off.
 *
 * @param directory The folder holding `manifest.json` and the payload, as a `file:` URL ending in "/".
 */
export function firmwareDropCheck(directory: URL): Plugin {
  let logger: Logger;
  let building = false;

  const read: ReadFirmwareFile = async (relativePath) => {
    try {
      return new Uint8Array(await readFile(fileURLToPath(new URL(relativePath, directory))));
    } catch (error) {
      if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") return null;
      throw error;
    }
  };

  return {
    name: "refrain:firmware-drop-check",
    configResolved(config) {
      logger = config.logger;
      building = config.command === "build";
    },
    async buildStart() {
      // The unit tests have nothing to do with what is currently published.
      if (process.env["VITEST"] !== undefined) return;

      const check = await checkFirmwareDrop(read);
      switch (check.status) {
        case "ok":
          logger.info(`firmware: ${check.summary}`);
          return;
        case "unpublished":
          logger.warn(
            `firmware: nothing is published (${check.reason}). ` +
              `The page will say "Firmware bundle not published yet" and keep the installer switched off.`,
          );
          return;
        case "broken": {
          const message = [
            "The firmware drop is not usable. The installer would refuse it for every visitor:",
            ...check.problems.map((problem) => `  - ${problem}`),
          ].join("\n");
          if (building) this.error(message);
          logger.warn(message);
        }
      }
    },
  };
}

/** The same rule as the manifest's "file" field: plain relative paths, so nothing leaves the folder. */
const SAFE_RELATIVE_PATH = /^[A-Za-z0-9][A-Za-z0-9._-]*(?:\/[A-Za-z0-9][A-Za-z0-9._-]*)*$/;
const FIRMWARE_URL_PREFIX = "/firmware/";

/** Answers requests for `/firmware/<file>` with the file's own bytes and nothing clever. */
function serveFirmwareFolder(directory: URL): Connect.NextHandleFunction {
  return (request, response, next) => {
    const method = request.method ?? "GET";
    const { pathname } = new URL(request.url ?? "/", "http://localhost");
    const relativePath = pathname.startsWith(FIRMWARE_URL_PREFIX) ? pathname.slice(FIRMWARE_URL_PREFIX.length) : "";
    if ((method !== "GET" && method !== "HEAD") || !SAFE_RELATIVE_PATH.test(relativePath)) {
      next();
      return;
    }

    const path = fileURLToPath(new URL(relativePath, directory));
    stat(path).then(
      (info) => {
        if (!info.isFile()) {
          next();
          return;
        }
        response.statusCode = 200;
        response.setHeader("Content-Type", relativePath.endsWith(".json") ? "application/json" : "application/octet-stream");
        response.setHeader("Content-Length", info.size);
        response.setHeader("Cache-Control", "no-cache");
        if (method === "HEAD") {
          response.end();
          return;
        }
        createReadStream(path)
          .on("error", () => response.destroy())
          .pipe(response);
      },
      // Not there: Vite answers with its usual 404.
      () => next(),
    );
  };
}

/**
 * Makes `vite dev` and `vite preview` serve the firmware folder byte for byte.
 *
 * Vite's static file server labels every file whose name ends in ".gz" with
 * `Content-Encoding: gzip`. A browser then unpacks a `.tar.gz` payload in
 * transit, and the installer (rightly) finds that what arrived does not match
 * the size and checksum in the manifest. A production host must not do that
 * either; the README says how to check one.
 *
 * @param source The firmware folder under `public/`, as a `file:` URL ending in "/".
 */
export function rawFirmwareFiles(source: URL): Plugin {
  return {
    name: "refrain:raw-firmware-files",
    configureServer(server) {
      server.middlewares.use(serveFirmwareFolder(source));
    },
    configurePreviewServer(server) {
      const { root, build } = server.config;
      const built = pathToFileURL(resolve(root, build.outDir, "firmware") + sep);
      server.middlewares.use(serveFirmwareFolder(built));
    },
  };
}
