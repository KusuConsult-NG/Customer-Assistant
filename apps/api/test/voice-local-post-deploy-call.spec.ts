/**
 * The deploy's test call (post-deploy-call.ts) must FAIL on each way a release
 * can be up yet useless to a caller, so deploy.sh rolls it back: the line
 * sends calls elsewhere, the opening never plays, a caller is never answered,
 * or the line hands the call to the backup line. A stand-in line, no database.
 */
import * as net from 'net';
import { encodeFrame, FRAME_BYTES, FrameReader, KIND } from '../src/voice-local/audiosocket';
import { rms, testCall, type Thresholds } from '../src/voice-local/post-deploy-call';

const UUID = '0b4c9a52-6a5e-4a43-9d0e-2f1f5a6c7d8e';
const FAST: Thresholds = { soundRms: 400, openingSoundMs: 200, pauseMs: 200, openingTimeoutMs: 1_500, replyTimeoutMs: 1_500, replySoundMs: 200, answerSoundMs: 200 };
const tone = () => {
  const f = Buffer.alloc(FRAME_BYTES);
  for (let i = 0; i < FRAME_BYTES / 2; i++) f.writeInt16LE(Math.round(5000 * Math.sin(i / 3)), i * 2);
  return f;
};

/**
 * A stand-in line: plays `opening` frames of tone, then silence; after each
 * burst of caller speech it answers with `reply` frames of tone.
 */
function fakeLine(opts: { opening: number; reply: number }) {
  const server = net.createServer((sock) => {
    const reader = new FrameReader();
    let queue: Buffer[] = Array.from({ length: opts.opening }, tone);
    let speaking = 0;
    const timer = setInterval(() => sock.writable && sock.write(encodeFrame(KIND.AUDIO, queue.shift() ?? Buffer.alloc(FRAME_BYTES))), 20);
    sock.on('data', (c) => {
      for (const f of reader.push(c)) {
        if (f.kind === KIND.HANGUP) sock.end();
        if (f.kind !== KIND.AUDIO) continue;
        if (rms(f.payload) > 400) speaking++;
        else if (speaking > 3) {
          speaking = 0;
          queue = Array.from({ length: opts.reply }, tone);
        }
      }
    });
    sock.on('close', () => clearInterval(timer));
    sock.on('error', () => clearInterval(timer));
  });
  return new Promise<{ port: number; close: () => void }>((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve({ port: (server.address() as net.AddressInfo).port, close: () => server.close() })),
  );
}

const speech = async () => Buffer.concat(Array.from({ length: 10 }, tone));

describe('the post-deploy test call', () => {
  it('passes when the line opens, answers each turn and ends the call itself', async () => {
    const line = await fakeLine({ opening: 20, reply: 20 });
    try {
      const stages = await testCall({ register: async () => `ok ${UUID}`, outcome: async () => 'completed', host: '127.0.0.1', port: line.port, speak: speech }, FAST);
      expect(stages.map((s) => [s.stage, s.ok])).toEqual([
        ['register', true],
        ['opening', true],
        ['language', true],
        ['answer', true],
        ['outcome', true],
      ]);
    } finally {
      line.close();
    }
  }, 20_000);

  it('fails when the line sends the call to the backup line at registration', async () => {
    const stages = await testCall({ register: async () => 'fallback spitch-circuit-open', outcome: async () => '', host: '127.0.0.1', port: 1, speak: speech }, FAST);
    expect(stages).toEqual([expect.objectContaining({ stage: 'register', ok: false, detail: expect.stringContaining('spitch-circuit-open') })]);
  });

  it('fails when the registration request itself fails (api down)', async () => {
    const stages = await testCall({ register: async () => { throw new Error('ECONNREFUSED'); }, outcome: async () => '', host: '127.0.0.1', port: 1, speak: speech }, FAST);
    expect(stages).toEqual([expect.objectContaining({ stage: 'register', ok: false })]);
  });

  it('fails when nothing listens for the call audio', async () => {
    const dead = await fakeLine({ opening: 0, reply: 0 });
    dead.close();
    const stages = await testCall({ register: async () => `ok ${UUID}`, outcome: async () => 'completed', host: '127.0.0.1', port: dead.port, speak: speech }, FAST);
    expect(stages[stages.length - 1]).toMatchObject({ stage: 'connect', ok: false });
  });

  it('fails when the opening never plays (silence)', async () => {
    const line = await fakeLine({ opening: 0, reply: 20 });
    try {
      const stages = await testCall({ register: async () => `ok ${UUID}`, outcome: async () => 'completed', host: '127.0.0.1', port: line.port, speak: speech }, FAST);
      expect(stages[stages.length - 1]).toMatchObject({ stage: 'opening', ok: false });
    } finally {
      line.close();
    }
  }, 20_000);

  it('fails when the caller is never answered', async () => {
    const line = await fakeLine({ opening: 20, reply: 0 });
    try {
      const stages = await testCall({ register: async () => `ok ${UUID}`, outcome: async () => 'completed', host: '127.0.0.1', port: line.port, speak: speech }, FAST);
      expect(stages[stages.length - 1]).toMatchObject({ stage: 'language', ok: false });
    } finally {
      line.close();
    }
  }, 20_000);

  it('fails when only a filler-length sound answers the question', async () => {
    const line = await fakeLine({ opening: 20, reply: 5 });
    try {
      const stages = await testCall({ register: async () => `ok ${UUID}`, outcome: async () => 'completed', host: '127.0.0.1', port: line.port, speak: speech }, { ...FAST, answerSoundMs: 400 });
      expect(stages.find((s) => !s.ok)).toMatchObject({ stage: expect.stringMatching(/language|answer/) });
    } finally {
      line.close();
    }
  }, 20_000);

  it('fails cleanly when synthesising test caller speech times out', async () => {
    const line = await fakeLine({ opening: 20, reply: 20 });
    try {
      const stages = await testCall(
        {
          register: async () => `ok ${UUID}`,
          outcome: async () => 'completed',
          host: '127.0.0.1',
          port: line.port,
          speak: async () => {
            throw new Error('The operation was aborted due to timeout');
          },
        },
        FAST,
      );
      expect(stages.map((s) => [s.stage, s.ok])).toEqual([
        ['register', true],
        ['opening', true],
        ['language', false],
      ]);
      expect(stages[stages.length - 1].detail).toContain('The operation was aborted due to timeout');
    } finally {
      line.close();
    }
  }, 20_000);

  it('fails when the line reports the call went to the backup line', async () => {
    const line = await fakeLine({ opening: 20, reply: 20 });
    try {
      const stages = await testCall({ register: async () => `ok ${UUID}`, outcome: async () => 'fallback', host: '127.0.0.1', port: line.port, speak: speech }, FAST);
      expect(stages[stages.length - 1]).toMatchObject({ stage: 'outcome', ok: false, detail: expect.stringContaining('backup line') });
    } finally {
      line.close();
    }
  }, 20_000);
});
