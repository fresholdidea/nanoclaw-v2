# Colab broker module

Lets authorized agent groups run heavy Python/GPU analytics jobs on Brad's Google AI Pro Colab compute units without exposing Google credentials to containers or uploading API secrets to Colab.

The container tool `run_colab_job` writes a `colab_request` system row. The host validates the allowlisted job name, parameters, and staged container files, reserves compute-unit budget, runs the pinned official `google-colab-cli` (`uvx --from google-colab-cli==0.8.0 colab --auth adc ...`) inside an isolated host state dir, always deletes the Colab runtime when finished, and returns the report plus downloaded charts/CSVs as wake-message attachments in `/workspace/inbox/`.

## Flow

1. `handleColabRequest` (delivery action, never throws):
   - Checks `COLAB_BROKER_ENABLED`, group allowlist (`COLAB_BROKER_GROUPS`), job manifest (`colab-jobs/<job>/manifest.json`), parameter schema, accelerator allowlist, queue depth, and presence of host ADC + CLI binary.
   - Resolves container file paths against the caller's mounts via `gemini-broker/paths.ts` (enforcing masks, `O_NOFOLLOW`, and credential path/content denylists) and snapshots them into `$TMPDIR/nanoclaw-colab-broker-<hash>/<id>/in/` alongside `_params.json`.
   - Reserves estimated compute units in `data/colab-broker/usage.json`, writes `data/colab-broker/jobs/<id>.json`, and queues the job.
2. A serial worker runs one job at a time:
   - Refreshes `data/colab-broker/adc.json` (`0600`) from `~/.config/gcloud/application_default_credentials.json` when newer.
   - Checks live balance via `colab usage` and refuses if below `COLAB_BROKER_MIN_BALANCE_UNITS`.
   - Allocates `ncl-cb-<suffix>` (`colab new`), creates `/content/in` and `/content/out`, uploads `_params.json` and staged files, installs `requirements.txt` if present, runs the job with `COLAB_JOB_IN`, `COLAB_JOB_OUT`, and `COLAB_JOB_PARAMS`, downloads `/content/out/*`, and always executes `colab stop -s ncl-cb-<suffix>` in `finally` with its own timeout.
   - Scans text outputs against host ADC secrets (withholding on match), defuses Markdown (`defuse` from `media-broker/document.ts`) for vault safety, settles/refunds budget, writes `requests.jsonl`, and wakes the requesting session with attachments.
3. On host start, `sweepOrphanSessions` stops any leftover `ncl-cb-*` Colab runtimes, and pending job files whose staged inputs survived are re-queued.

## One-time Host Authentication

Run once on the Mac under the Google account with your Google AI Pro subscription:

```bash
gcloud auth application-default login \
  --scopes=openid,https://www.googleapis.com/auth/userinfo.email,https://www.googleapis.com/auth/cloud-platform,https://www.googleapis.com/auth/colaboratory
```

Ensure the Colab API (`colaboratory.googleapis.com`) is enabled on your quota project. Never put `application_default_credentials.json` inside `groups/` or container mounts.

## Configuration (`.env`, read on every request)

| Key | Default |
|---|---|
| `COLAB_BROKER_ENABLED` | on (`false` turns it off) |
| `COLAB_BROKER_GROUPS` | `*`, or comma-separated agent folder names |
| `COLAB_BROKER_ACCELERATORS` | `CPU,T4,L4,A100` |
| `COLAB_BROKER_DAILY_REQUESTS` | `10` install-wide |
| `COLAB_BROKER_GROUP_DAILY_REQUESTS` | `5` per agent group |
| `COLAB_BROKER_DAILY_UNITS` | `25` |
| `COLAB_BROKER_MONTHLY_UNITS` | `150` |
| `COLAB_BROKER_MIN_BALANCE_UNITS` | `20` |
| `COLAB_BROKER_MAX_FILES` / `_MAX_FILE_BYTES` / `_MAX_TOTAL_BYTES` | `30` / `25 MB` / `50 MB` |
| `COLAB_BROKER_MAX_OUTPUT_FILES` / `_MAX_OUTPUT_BYTES` | `12` / `15 MB` |
| `COLAB_BROKER_MAX_RUNTIME_SEC` / `_IDLE_TIMEOUT_SEC` | `1800` / `300` |
| `COLAB_BROKER_UVX_BIN` / `_CLI_PACKAGE` / `_COLAB_BIN` | `/opt/homebrew/bin/uvx` / `google-colab-cli==0.8.0` |
| `COLAB_BROKER_SOURCE_ADC` / `_JOBS_DIR` | `~/.config/gcloud/application_default_credentials.json` / `<repo>/colab-jobs` |

## Adding a New Job

Create `colab-jobs/<job-name>/`:
- `manifest.json` (`name`, `description`, `entry`, optional `requirements`, `defaultAccelerator`, `allowedAccelerators`, `requiresFiles`, `params` schema)
- `job.py` reading `COLAB_JOB_IN`, `COLAB_JOB_OUT`, and `COLAB_JOB_PARAMS` (and writing `summary.md` + artifacts into `COLAB_JOB_OUT`)
- optional `requirements.txt` (pinned packages installed with `uv pip install --system` via `colab install`)
