/** Runs Smart Turn off the main thread (smart-turn.ts workerJudge): one request at a time, in order. */
import { parentPort, workerData } from 'node:worker_threads';
import { createLocalJudge, type SmartTurnJudge } from './smart-turn';

let judge: SmartTurnJudge | null = null;
let queue: Promise<void> = Promise.resolve();

createLocalJudge(String(workerData?.path))
  .then((j) => {
    judge = j;
    parentPort?.postMessage({ ready: true });
  })
  .catch((err) => parentPort?.postMessage({ error: String(err?.message ?? err) }));

parentPort?.on('message', (m: { id: number; audio: Uint8Array }) => {
  queue = queue.then(async () => {
    try {
      if (!judge) throw new Error('model not loaded');
      const p = await judge.judge(Buffer.from(m.audio.buffer, m.audio.byteOffset, m.audio.byteLength));
      parentPort?.postMessage({ id: m.id, p });
    } catch (err: any) {
      parentPort?.postMessage({ id: m.id, error: String(err?.message ?? err) });
    }
  });
});
