import './worker';
import { scheduleDailyTopup, runTopup } from './topup';
import { startHealthServer } from './health';

async function main() {
  startHealthServer();
  await scheduleDailyTopup();
  // Run one top-up at boot, not only at 03:00 UTC. After a Redis wipe or a
  // move to a new instance the queue is empty, and without this no reminder
  // would fire until the next nightly run. jobId dedup makes it a no-op when
  // the jobs already exist.
  try {
    await runTopup();
  } catch (err) {
    console.error('Boot top-up failed; nightly top-up will retry', err);
  }
  console.log('Worker process up: reminder consumer + topup scheduler/worker running');
}

main().catch((err) => {
  console.error('Fatal error starting worker process', err);
  process.exit(1);
});
