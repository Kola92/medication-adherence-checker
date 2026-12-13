import { Processor, Queue, QueueOptions, Worker, WorkerOptions } from 'bullmq';

// `prefix` is deliberately excluded from what a caller may pass. The factory
// owns it, so a call site can neither forget it nor override it. Forgetting it
// is the dangerous case: BullMQ silently falls back to its own default prefix,
// 'bull', which is also this project's production prefix.
type WithoutPrefix<T> = Omit<T, 'prefix'>;

export interface BullFactory {
  readonly prefix: string;
  createQueue<DataType = any>(name: string, opts: WithoutPrefix<QueueOptions>): Queue<DataType>;
  createWorker<DataType = any, ResultType = any>(
    name: string,
    processor: Processor<DataType, ResultType>,
    opts: WithoutPrefix<WorkerOptions>
  ): Worker<DataType, ResultType>;
  assertPrefixConsistency(): { queues: number; workers: number };
}

export function createBullFactory(prefix: string): BullFactory {
  const queues: Queue[] = [];
  const workers: Worker[] = [];

  return {
    prefix,

    createQueue<DataType = any>(name: string, opts: WithoutPrefix<QueueOptions>) {
      const queue = new Queue<DataType>(name, { ...opts, prefix });
      queues.push(queue);
      return queue;
    },

    createWorker<DataType = any, ResultType = any>(
      name: string,
      processor: Processor<DataType, ResultType>,
      opts: WithoutPrefix<WorkerOptions>
    ) {
      const worker = new Worker<DataType, ResultType>(name, processor, { ...opts, prefix });
      workers.push(worker);
      return worker;
    },

    // Reads the prefix each constructed instance reports about itself, instead
    // of trusting the value it was meant to receive. Throws on any mismatch.
    assertPrefixConsistency() {
      if (queues.length + workers.length === 0) {
        // A check that inspected nothing must not report success.
        throw new Error(
          `BullMQ prefix check found no queues or workers registered with this factory (expected prefix "${prefix}"). ` +
            'Either construction happens after this check runs, or it bypasses the factory.'
        );
      }

      const reported = [
        ...queues.map((q) => ({ kind: 'queue', name: q.name, actual: q.opts.prefix })),
        ...workers.map((w) => ({ kind: 'worker', name: w.name, actual: w.opts.prefix }))
      ];

      const mismatched = reported.filter((r) => r.actual !== prefix);
      if (mismatched.length > 0) {
        const detail = mismatched
          .map((m) => `${m.kind} "${m.name}" reports "${m.actual}"`)
          .join('; ');
        throw new Error(`BullMQ prefix mismatch: expected "${prefix}" but ${detail}`);
      }

      return { queues: queues.length, workers: workers.length };
    }
  };
}
