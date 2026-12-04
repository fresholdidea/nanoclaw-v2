/**
 * Colab broker module — host-side Google Colab compute via `google-colab-cli`.
 *
 * Registers the `colab_request` delivery action (written by the container's
 * `run_colab_job` MCP tool) and start/stop lifecycle hooks. Containers never
 * hold Google ADC credentials or choose arbitrary code: they pick an
 * allowlisted host job under `colab-jobs/` and pass staged input files that
 * their own mounts already expose. See ./project.md.
 */
import { registerDeliveryAction } from '../../delivery.js';
import { unguarded } from '../../guard/index.js';
import { onHostShutdown, onHostStart } from '../../host-lifecycle.js';
import { handleColabRequest, startColabBroker, stopColabBroker } from './broker.js';

registerDeliveryAction(
  'colab_request',
  handleColabRequest,
  unguarded(
    "runs only host-owned allowlisted Python jobs on staged copies of files the caller's container already mounts, under daily and monthly compute-unit caps",
  ),
);

onHostStart(() => startColabBroker());
onHostShutdown(() => stopColabBroker());
