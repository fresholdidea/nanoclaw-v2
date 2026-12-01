# Mac ad MCP provenance and maintenance

Verified on December 1, 2026, on Brad’s Mac. The runtime paths below came from the local Codex and Claude Desktop launcher registrations. Source, builds, and fixture results were checked offline. Public requests were limited to package registries and vendor documentation. The November 23 report and its old scratch workspace were unavailable in this worktree. The task note and prior session summary provided the starting points.

## Meta

| Client           | Entry point under `~/Documents/GitHub/` | Local result                                                                                            |
| ---------------- | --------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| Codex `meta-ads` | `meta-mcp/build/src/index.js`           | Node 22.22.3 resolves the MCP SDK. It cannot resolve `dotenv` or `node-fetch` from the entry directory. |
| Claude Desktop   | `meta-mcp-local/build/src/index.js`     | Node resolves all three imports. Startup and live account access are unverified.                        |

The two `build/` trees match by SHA-256 across 72 build files, plus one identical `.DS_Store`. The entry SHA-256 is `ea210f00f45ff03222d8e50e2a57db060b05fcf557c83253c502f68f01041755`. The vendored `meta-mcp-local` directory has a runtime manifest and lockfile but no Git history or TypeScript source.

The historical stdio source is in `wipsoft/meta-mcp` at `2220b14`. Commit `7525bf4` refactors the server before `de79e3c` replaces it with Cloudflare XMCP. The current checkout at `664b206` builds that replacement and tracks no files under `build/`. Keep the legacy artifact as the comparison baseline. [Cloudflare server README](https://github.com/brijr/meta-mcp/blob/main/README.md)

**Reproduction evidence.** A clean archive of `2220b14` failed with `npm ci --ignore-scripts` under npm 10.9.8. The manifest requests `@modelcontextprotocol/sdk ^1.25.2`, `dotenv ^17.2.3`, and `typescript ^5.9.3`. The lockfile pins `1.15.1`, `17.2.0`, and `5.8.3`, respectively. The original pnpm lockfile passed a frozen install with scripts disabled under pnpm 10.33.0. TypeScript 5.9.3 transpiled all 18 historical source files individually. Eight outputs matched the deployed JavaScript and ten differed. The historical source lacks the deployed token-cache logic. Full type-checked build parity and the source for the deployed changes remain unverified.

**Release blockers.** Synthetic fixtures confirmed that the deployed cache can override an explicit token for the same app. It also accepts a cached token without a configured app ID. The entry point logs the first 20 characters of the resulting token. The legacy auth default and a hard-coded image upload route use `v23.0`. Meta lists June 9, 2026 as its Marketing API expiration date. Check the effective API version per route, including any automatic upgrade behavior, before relying on a response. [Meta Marketing API versions](https://developers.facebook.com/docs/graph-api/changelog/versions/)

**Decision.** Keep the current launcher paths while preparing a versioned legacy source candidate. Recover and review local runtime behavior against the two identical artifacts. Record a clean dependency lock and compiler version. Remove token fragments from logs and require a positive identity match before using cached auth. Check explicit-token precedence, app mismatch, expired and corrupt cache, and redacted failure logs with dummy credentials. Compare the tool inventory and exercise account listing, insights, and the upload request shape with offline fixtures. Review the Cloudflare implementation separately if it is selected for migration.

## LinkedIn

| Copy under `~/Documents/GitHub/`      | Git state                                                                         | Verified difference                                                                                                                                                                                                                             |
| ------------------------------------- | --------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `linkedin-ads-mcp-root`               | `4b4c810`; 2 ahead and 2 behind its local `origin/main`                           | Codex launches `dist/index.js`. Source and compiled create-campaign handler include `optimizationTargetType`. The compiled token store keeps its initial token after the token file is replaced. The two upstream commits change documentation. |
| `linkedin-ads-mcp`                    | Brad’s fork at `84cce97`, with a working copy change in `src/auth/token-store.ts` | Claude Desktop launches `dist/index.js`. Source and compiled token store reload on reads. The fork also owns `scripts/refresh-and-sync-onecli.mjs` and its tests. Its compiled create-campaign handler lacks the root change.                   |
| `linkedin-ads-mcp-audience-targeting` | `9ee46f4`, with a working copy lockfile change                                    | Four commits beyond root add types and creative filtering and paging. Its built tree includes 11 local test and debug entry points. Neither checked client selects this path.                                                                   |

SHA-256 comparison found four source and 11 built-file differences between the fork and root. The fork’s token reload changes only `getTokens`, `getAccessToken`, and `getTokenExpirationInfo`. Preserve those calls and the OneCLI refresher. The audience worktree has separate changes and should have its own review. The prior audit mapped Cache to the root copy. The active Cache runtime was outside this pass.

**Candidate.** Copied the fork’s manifest, lock, TypeScript, and scripts into a temporary directory. Applied only the three-file source diff from `4b4c810`. A clean `npm ci --ignore-scripts` and TypeScript build passed. All 20 refresher tests passed using a loopback mock and a fake OneCLI. A synthetic token file replacement proved that the fork and candidate reload while root retains the old token. A mocked handler kept `DRAFT` as the default and forwarded the optimization field only when supplied. Removing the file reproduced a blocker. The candidate kept the last token in memory.

**Decision.** Start consolidation from Brad’s fork. Commit the existing reload fix in the candidate and clear cached auth when the token file is missing. Retest atomic replacement, removal, fresh start with a missing file, malformed files, and OneCLI’s separate API and upload header paths. Move the client and refresher off their shared `202601` API version before January 15, 2027. Compare endpoint changes for an active version before changing the header in both places. [LinkedIn API migrations](https://learn.microsoft.com/en-us/linkedin/marketing/integrations/migrations)

## Bounded maintenance sequence

1. **Meta recovery.** Use the exact blockers above to prepare a clean legacy build. Retain the deployed artifact and launcher settings for comparison and rollback.
2. **LinkedIn release.** Prepare the fork-based candidate and complete the token and API version checks. Aim to review in December. Include the host refresher in the release and rollback plan.
3. **Validate one ad launcher at a time after review.** Initialize and list MCP tools first. Then verify account identity and one small read against the intended account. Capture only redacted results. Restore the previous path and restart that client if initialization, schema, auth, or account identity differs from the expected result. Keep Meta and LinkedIn cutovers independent.
4. **Google Ads.** Preserve read server `mcp-google-ads` at `e62ace4`, one ahead and zero behind its local upstream ref. The local commit fixes GAQL date ranges, resource listing, and the API v23 upgrade. Plan the next API upgrade before the February 2027 sunset, with date range and resource fixtures. The separate `google-ads-mcp-write` directory holds the published `@isteam/google-ads-mcp@1.0.1` runtime. The checked launcher paths did not establish where it runs. Confirm the consumer before scheduling its own tests or update. [Google Ads API timetable](https://developers.google.com/google-ads/api/docs/sunset-dates)
5. **Package launchers.** Record the actual resolved version per client before upgrading. For each floating package, compare upstream changes, test an exact pin in an isolated launch, and keep the previous pin available for rollback. Move one client at a time. Keep package changes out of the ad runtime rollouts.

| Configured package candidate | Launcher seen         | Registry snapshot on December 1 |
| ---------------------------- | --------------------- | ------------------------------- |
| `searchatlas-mcp-server`     | Codex, Claude Desktop | npm `2.0.0`, April 24           |
| `mcp-remote`                 | Codex, Claude Desktop | npm `0.17.2`, November 28       |
| `n8n-mcp`                    | Claude Desktop        | npm `2.104.2`, November 27      |
| `plane-mcp-server`           | Codex, Claude Desktop | PyPI `0.3.7`, November 24       |
| `notebooklm-mcp-cli`         | Codex, Claude Desktop | PyPI `0.16.10`, November 30     |

The registry versions are candidate metadata. Each client's resolved version and compatibility remain unverified. Defer the NotebookLM candidate until it has been public for at least three days. Apply the same wait if a later candidate is newer at review time.

Hootsuite and Constant Contact are outside this sequence. This pass used synthetic credentials and made no live ad calls, launcher edits, account changes, pushes, or merges.
