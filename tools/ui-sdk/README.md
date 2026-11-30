# UI SDK bundle

The embedded UI uses the Apache-2.0 licensed `@ui-sdk/web` and `@ui-sdk/core` packages. Their exact versions and esbuild are pinned in `package-lock.json`. The checked-in `webembed/dist/ui-sdk.js` is loaded locally by both the server and desktop app; ordinary builds do not need Node or network access.

To update or reproduce the bundle, run `npm ci` and `npm run build` in this directory, then run `make web-build` to refresh the asset fingerprint. Keep the bundled licenses in `webembed/dist` in sync with the packages. Review SDK upgrades and test keyboard and focus behavior in the desktop and web UI.
