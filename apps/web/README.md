# Refrain website

The landing page for Refrain (refrain.buzz) and the installer that puts Refrain on a Car Thing from the browser, over WebUSB.

It is a static site: one HTML page, hand-written CSS, TypeScript without a UI framework, built with Vite. At runtime the page requests nothing from any other origin.

## Commands

Node 22.12+, 24 or 26 (developed with 26.6). All versions in `package.json` are pinned.

This is the `web` package of the workspace. Install once at the repository
root (`pnpm install`), then, in this folder:

```sh
pnpm dev        # dev server with hot reload
pnpm typecheck  # tsc, for the site and for the build configuration
pnpm test       # unit tests (Vitest)
pnpm build      # typecheck, check the firmware drop, write dist/
pnpm preview    # serve dist/ locally, exactly as built
```

From the root the same are `pnpm --filter web <command>`, and `pnpm dev`,
`pnpm build`, `pnpm test` and `pnpm check-types` include this package.

## Layout

```text
index.html              the page: all copy and markup
public/
  favicon.svg
  firmware/             the firmware drop (see below); copied to dist/firmware/ as it is
scripts/
  pull-firmware.mjs     publishes the firmware package's latest build into public/firmware/
src/
  main.ts               entry point: wires the page and the installer together
  device-mock.ts        the moving device mock in the hero
  site.ts               optional links (extension download, source code)
  styles/               tokens, base, layout, hero, sections, installer
  installer/
    manifest.ts         manifest shape and validation
    payload.ts          size and SHA-256 verification
    bundle.ts           loads manifest and payload from the site
    bundle-check.ts     the same check, used by the build
    session.ts          DeviceSession: the small interface all device access goes through
    shell-output.ts     "; echo __RC=$?" exit-status parsing, line splitting
    markers.ts          success and failure marker scanning
    identify.ts         the up-front device check
    operations.ts       install and uninstall
    messages.ts         every sentence the installer can show
    controller.ts       the installer's state machine (no DOM, no USB)
    view.ts             renders the state into the page
    tango-session.ts    the real DeviceSession: ADB over WebUSB (Tango)
    fake-session.ts     a scripted device, for tests and the demo mode
    fixtures.ts         example manifests, for tests and the demo mode
    demo.ts             demo mode (development only)
    *.test.ts           unit tests
vite.config.ts          Vite and Vitest configuration
vite.plugins.ts         CSP for the built page, firmware drop check, byte-exact firmware serving
```

## The firmware drop

`public/firmware/` holds the firmware this site hands out, as two files:

- `manifest.json`
- the payload it names, for example `refrain-0.2.3.tgz`

Both are kept in git, so the site always serves a build that was published on purpose. `pnpm firmware:publish` at the repository root builds the firmware and copies the two files here (`scripts/pull-firmware.mjs`, which first checks the payload against its manifest); building the firmware alone does not touch this folder. Publish after the build has run on a real Car Thing.

Nothing else is needed to release a new firmware: publish, run `pnpm build`, deploy `dist/`. The page reads everything (version, file name, size, checksum, commands, markers) from the manifest at runtime; none of it is hard-coded.

Manifest shape (`src/installer/manifest.ts` validates it and lists every problem it finds):

```json
{
  "name": "Refrain",
  "version": "0.1.0",
  "released": "2026-12-31",
  "file": "refrain-0.1.0.tgz",
  "size": 3012345,
  "sha256": "<64 hex characters>",
  "requires": { "firmware": "Thing Labs 8.9.2", "kernel": "4.9.113" },
  "install": {
    "pushTo": "/tmp/refrain.tar.gz",
    "commands": ["rm -rf /tmp/refrain", "tar -xzf /tmp/refrain.tar.gz -C /tmp", "sh /tmp/refrain/install.sh"],
    "success": "REFRAIN_INSTALL_OK",
    "failure": "REFRAIN_INSTALL_FAILED"
  },
  "uninstall": {
    "commands": ["sh /usr/share/refrain/uninstall.sh"],
    "success": "REFRAIN_UNINSTALL_OK",
    "failure": "REFRAIN_UNINSTALL_FAILED"
  },
  "installedVersionCommand": "cat /usr/share/refrain/VERSION 2>/dev/null"
}
```

`file` is a path relative to the manifest. It may only contain letters, digits, `.`, `_`, `-` and `/` between folders, so it cannot point outside the firmware folder.

### Nothing published yet

A placeholder manifest has the same shape with `"size": 0` and `"sha256": ""`. With a placeholder, with no manifest at all, or with a manifest whose payload file is missing, the page shows "Firmware bundle not published yet" and keeps the installer switched off. The rest of the page works as usual.

### What the build checks

`pnpm build` (and `pnpm dev`, as a warning) checks `public/firmware/` the same way a visitor's browser will:

| Drop | Build |
| --- | --- |
| Payload matches the manifest's size and SHA-256 | passes, prints the version |
| No manifest, a placeholder, or the payload file is missing | passes with a warning: the installer will be off |
| Manifest invalid, or the payload does not match it | **fails**: every visitor would get a verification error |

## What the installer does to a device

All device access goes through `DeviceSession` (`shell`, `push`, `reboot`, `close`). The page runs these commands and no others:

1. To look at the device, changing nothing: `uname -r`, `test -e /etc/init.d/S49usbgadget`, and the manifest's `installedVersionCommand`.
2. To install: copy the verified payload to `install.pushTo`, then the manifest's `install.commands`, in order.
3. To uninstall, after a confirmation dialog: the manifest's `uninstall.commands`.
4. After a success: `reboot`.

Rules it follows:

- The payload is downloaded and verified (size, then SHA-256 with `crypto.subtle`) before the page asks for a device.
- A device is refused, with nothing written to it, unless `uname -r` prints exactly `requires.kernel` and `/etc/init.d/S49usbgadget` exists. The install script repeats its own checks on the device.
- Success means the last command printed a line that starts with the success marker. A line containing the failure marker means failure, and the rest of that line is shown as the reason. No marker means failure.
- Exit statuses are read from a `; echo __RC=$?` suffix, not from the ADB protocol.
- Neither script restarts the device. The page sends `reboot` and does not wait for the device to come back: with Refrain installed it returns under another USB identity ("Car Thing (Refrain)"), so the browser has to be given the device again. The finished screen offers "Check installation" for that.

## Deploying

Upload `dist/` to any static host. Requirements:

- **HTTPS.** WebUSB only works in a secure context.
- **The payload must arrive byte for byte.** Some servers label every file ending in `.gz` with `Content-Encoding: gzip`. The browser then unpacks the payload in transit, and the installer (correctly) reports that the download does not match its manifest. Check the deployed site:

  ```sh
  curl -sI https://refrain.buzz/firmware/refrain-0.1.0.tgz
  ```

  There must be no `Content-Encoding` line in the answer. If the host adds one and cannot be told not to, publish the payload under a name that does not end in `.gz` (`.tgz`, for instance) and put that name in the manifest's `file`; the site needs no change. Vite's own dev and preview servers have this behaviour, which is why `vite.plugins.ts` serves `/firmware/` itself in `npm run dev` and `npm run preview`.
- **Unknown paths should answer 404.** If the host answers them with `index.html` instead, the page still copes: an HTML answer for a firmware file counts as "not published".
- **Caching.** Files under `assets/` have content hashes in their names and can be cached for good. `index.html` and `firmware/manifest.json` should be revalidated on every visit (`Cache-Control: no-cache`). Give each payload a new file name, as the version in the name already does.
- **Framing.** The built page carries a Content-Security-Policy in a `<meta>` tag (same-origin scripts, styles, fonts and requests only). A meta tag cannot forbid framing, so also send `X-Frame-Options: DENY` or the header `Content-Security-Policy: frame-ancestors 'none'` if the host lets you set headers.

`base` is `./`, so the site works from a domain root and from a sub-path alike.

## Demo mode

`pnpm dev`, then open the page with `?demo=<scenario>`. The real installer UI runs against a scripted fake device, with no USB involved. It exists only in development; production builds do not contain it.

`ok`, `installed`, `outdated`, `busy`, `silent`, `cancel`, `kernel`, `stock`, `fail`, `nomarker`, `tar`, `unplug`, `noreboot`, `unpublished`, `missing`, `mismatch`, `offline`, `nousb`. `src/installer/demo.ts` says what each one shows.

## To update when things change

- **Extension link.** `src/site.ts` holds an optional link to the modified Better Lyrics build and one to the source code. While a link is `null` it is not shown anywhere.
- **"Not run on a real Car Thing yet".** `index.html` says so in two places, each marked with an HTML comment. Remove them once the installer on the page has been run on a device.
- **Extension availability.** `index.html` says in "How it works", in "Where it stands" and under "What to do next" that the external display feature is not in the published Better Lyrics extension. Update those when it is.

## What is tested, and what is not

`pnpm test` covers the logic with a fake `DeviceSession`: manifest validation, size and checksum verification, bundle loading, the `__RC=` parser, marker scanning (including markers split across chunks), device identification, install and uninstall, and the whole installer flow from browser check to restart.

Not covered by anything automatic: `src/installer/tango-session.ts`, the ADB-over-WebUSB layer. It has been run on hardware once (1 January 2027: Brave on Windows, a reinstall over Refrain 0.2.1, which completed and restarted the device; every installed file matched the package afterwards). A first install on a device without Refrain and the uninstall have not been run through the page. The layer assumes an old `adbd`:

- no shell v2 protocol, so no exit status on the wire;
- the `shell:` service (not `exec:`), which runs on a pseudo terminal: stderr arrives mixed into stdout and lines end in `\r\n`;
- file transfer with the original sync `SEND` request;
- an ADB interface that the operating system lets the browser claim. On Windows that should hold wherever the `adb` tool can talk to the device, as long as no adb server is running while the page uses it.

## Fonts

Bricolage Grotesque, Geist and Geist Mono are bundled from the `@fontsource-variable` packages (SIL Open Font License 1.1) and served from the site itself.
