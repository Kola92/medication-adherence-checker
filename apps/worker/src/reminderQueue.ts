import IORedis from 'ioredis';
import { config } from './config';
import { bull } from './bull';
import { REMINDER_QUEUE_NAME, ReminderJobData } from 'shared';

// Exported so the health check can PING the same connection the queue uses.
export const connection = new IORedis(config.redisUrl, {
  maxRetriesPerRequest: null
});

connection.on('error', (err) => {
  console.error('Unexpected error on Redis connection (reminderQueue)', err);
});

export const reminderQueue = bull.createQueue<ReminderJobData>(REMINDER_QUEUE_NAME, {
  connection
});
