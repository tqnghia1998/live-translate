# Security Policy

## Supported Versions

Security fixes are applied to the latest release on the `master` branch.

| Version | Supported |
| --- | --- |
| `1.x` (`master`) | Yes |

## Reporting a Vulnerability

Please **do not** report security vulnerabilities through public GitHub issues.

Instead, report them privately using [GitHub Security Advisories](https://github.com/tqnghia1998/live-translate/security/advisories/new) on this repository.

Please include as much of the following as possible:

- A clear description of the vulnerability and affected component (Electron main/preload, native audio/video helper, browser extension bridge, or shared rooms server)
- Steps to reproduce or a minimal proof of concept
- Any suggested mitigation or fix

You can expect an initial acknowledgement within **72 hours** and status updates as a fix is prepared.

## Security Design Notes

- **Credentials at rest:** Saved settings (`soniox-settings.json`) and usage counters (`soniox-usage-stats.json`) are written with `0600` file permissions in Electron `userData`.
- **Electron renderer isolation:** `BrowserWindow` runs with `contextIsolation: true` and `nodeIntegration: false`, exposing only explicit methods in `src/preload.ts`.
- **Browser extension loopback auth:** The Chrome/Edge video player extension authenticates with the local app over `127.0.0.1` using mutual HMAC-SHA256 (`extensions/youtube-player/local.json`, gitignored).
- **Shared Rooms server:** Always run `npm run share:serve` behind a TLS reverse proxy (`SHARE_ORIGIN=https://...`) when exposing it beyond `127.0.0.1`, and keep `TRANSLATION_ACCESS_TOKEN` secret.
