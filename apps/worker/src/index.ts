import './worker';
import { scheduleDailyTopup, runTopup } from './topup';
import { startHealthServer } from './health';
import { bull } from './bull';

async function main() {
  // First statement, before any await: runs before the event loop can service
  // a network callback, so a worker on the wrong prefix never fetches a job.
  const checked = bull.assertPrefixConsistency();
  console.log(
    `BullMQ prefix "${bull.prefix}" verified on ${checked.queues} queue(s) and ${checked.workers} worker(s)`
  );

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
