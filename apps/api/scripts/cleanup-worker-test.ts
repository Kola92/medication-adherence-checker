import { pool } from '../src/db';
import { reminderQueue } from '../src/queue';

const testEmail: string = process.env.TEST_EMAIL ?? '';
if (!testEmail) {
  console.error('Set TEST_EMAIL in apps/api/.env to the inbox that should get the test reminder.');
  process.exit(1);
}

async function main() {
  const userResult = await pool.query(
    'DELETE FROM users WHERE email = $1 RETURNING id',
    [testEmail]
  );
  console.log('Deleted user:', userResult.rows);

  const delayedJobs = await reminderQueue.getJobs(['delayed']);
  let removed = 0;
  for (const job of delayedJobs) {
    if (job.id?.startsWith('00334b74-f31b-4426-a6c8-40beb85569fb')) {
      await job.remove();
      removed++;
    }
  }
  console.log('Removed delayed jobs:', removed);

  const completedJob = await reminderQueue.getJob('manual-test-job-1');
  if (completedJob) {
    await completedJob.remove();
    console.log('Removed completed test job');
  }

  await pool.end();
  await reminderQueue.close();
  process.exit(0);
}

main();
