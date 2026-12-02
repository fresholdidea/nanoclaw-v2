---
name: brightdata
description: Bright Data web data through the `bdata` CLI - fetch a page that blocks normal requests (403, CAPTCHA, bot wall) as markdown or HTML, run Google/Bing search results (SERP) by country, scrape structured records (LinkedIn, Amazon, Instagram, Google Maps reviews, TikTok and other pre-built scrapers), or check Bright Data spend. Use when web data is needed and a plain curl or agent-browser is blocked, or when the user names Bright Data, bdata or brightdata. Credentials come from the OneCLI gateway; never log in.
---

# Bright Data

`bdata` (npm `@brightdata/cli`) is in the image. It calls `https://api.brightdata.com`. The OneCLI gateway injects the real API key on that host, so you never see or handle the key.

## Setup in every shell

The CLI refuses to run without a key, so give it a placeholder. The gateway replaces it.

```bash
export BRIGHTDATA_API_KEY=onecli-managed
export BRIGHTDATA_UNLOCKER_ZONE=cli_unlocker
export NODE_USE_ENV_PROXY=1   # only needed for the node helper scripts under references/
```

One free call proves access:

```bash
bdata zones --json
```

The account has the zones `cli_unlocker` (type `unblocker`) and `cli_browser` (type `browser_api`).

## Pick the job

| Want | Command | Read first |
|---|---|---|
| One known URL as markdown, HTML or a screenshot | `bdata scrape <url>` (`-f html`, `-f screenshot -o page.png`) | [references/fetch/GUIDE.md](references/fetch/GUIDE.md) |
| Search engine results | `bdata search "<query>" --zone cli_unlocker --country us --json` | [references/search/GUIDE.md](references/search/GUIDE.md) |
| Records from a known site (LinkedIn, Amazon, Google Maps, TikTok...) | `bdata pipelines search "<site>"`, then `info`, then `run` | [references/scrape/GUIDE.md](references/scrape/GUIDE.md) |
| Instagram profiles, posts, reels, comments | `bdata pipelines run ...` | [references/instagram/GUIDE.md](references/instagram/GUIDE.md) |
| A ready-made bulk dataset | marketplace lookup | [references/datasets/GUIDE.md](references/datasets/GUIDE.md) |
| Balance and spend | `bdata budget --json` | [references/billing/GUIDE.md](references/billing/GUIDE.md) |
| Any other flag or command | `bdata <command> --help` | [references/brightdata-cli/GUIDE.md](references/brightdata-cli/GUIDE.md) |

Try a plain `curl` or `agent-browser` first for ordinary public pages. Use Bright Data when they are blocked, when you need search results, or when you need structured records at scale. Every Bright Data call costs money.

## NanoClaw rules (these override the guides under references/)

- **Never run `bdata login`, `bdata init` or the curl installer.** They write a real key into the container, and that breaks the gateway model. The guides point to an `agent-onboarding` skill for login. That skill is not installed here on purpose.
- **Always pass `--country us` to `bdata search`** unless the user wants another country. Without it, the proxy exit picks a random country.
- **Pass `--zone cli_unlocker` to `bdata search`.** The CLI has no default SERP zone in the container.
- **No Bright Data MCP and no Browser API.** The MCP server and `bdata browser` authenticate with a token in the URL or a zone password on `brd.superproxy.io`. The gateway cannot inject those. Use `agent-browser` for click-through work.
- **No SDK code here.** `references/` covers the CLI and REST only.
- For the helper scripts in `references/scrape/scripts/`, run them with `node` and the exports above. Raw REST with `curl` works too: call `https://api.brightdata.com/...` with no auth header.
- Pass `--json` when you parse output. Write large results to `/workspace/agent/` and send a short summary.
- Before a large job (many URLs, a big pipeline run, a dataset purchase), state the expected cost and wait for the operator to approve. Never buy a dataset without explicit approval.

## When a call fails

- **`No API key found`:** the export above is missing. Set `BRIGHTDATA_API_KEY=onecli-managed` and retry.
- **401, 403, or `app_not_connected` from the gateway:** this agent group is not granted the Bright Data secret in OneCLI. Follow the `onecli-gateway` skill: run `ncl groups connect --host api.brightdata.com` and show the operator the result. Do not ask for the key.
- **`zone "<name>" not found`:** pass `--zone cli_unlocker`.
- **`kyc_required` or a compliance refusal:** the target needs account KYC. Tell the operator. Do not retry around it.
