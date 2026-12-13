import { createBullFactory } from 'shared';
import { config } from './config';

// The one place in this app that decides which BullMQ prefix is in effect.
// Every Queue and Worker here must be created through this factory.
export const bull = createBullFactory(config.bullPrefix);
