/**
 * Hear how the line's own voices say a word, spelled several ways, before one
 * is chosen. Run on the server, where the voice key is:
 *
 *   node apps/api/dist/voice-local/pronunciation-takes.js Plateau "Plah-toe" "Plah toe"
 *   node apps/api/dist/voice-local/pronunciation-takes.js Gyel "Jel" --sentence "You are in {word} B ward."
 *   node apps/api/dist/voice-local/pronunciation-takes.js "taimaka maka" "tai-ma-ka ma-ka" --hausa
 *   node apps/api/dist/voice-local/pronunciation-takes.js "Jihar Filato" "Jihar-Filato" --hausa --sentence "Gwamnatin {word} tana maraba da kai."
 *
 * With --hausa the takes are rendered in the Hausa voice (Spitch Amina, the
 * voice a Hausa call uses) instead of the assistant voices, with a Hausa
 * sentence by default. Each take goes through the same Spitch clean-up a
 * call's speech does; the line's spellings (pronounce.ts) are NOT applied, so
 * "as written" is exactly the words given.
 *
 * For each of the line's voices (the male and the female Spitch voice) it
 * renders the sentence with the word as written and with each spelling, keeps
 * the clips as telephone-quality WAV files in the server's own file store, and
 * prints a link to each (valid 12 hours) to open on a phone or laptop.
 *
 * Nothing on a live call changes. The chosen spelling is then set in
 * server.env as LOCAL_VOICE_PRONOUNCE="Word=Spelling" (pronounce.ts) and the
 * api restarted.
 */
import { CALL_RECORDING_BUCKET, signedUrl, uploadObject } from '../common/object-storage';
import { wavFile } from './pcm';
import { assistantTtsFromEnv, hausaTtsFromEnv, type SpeechEngine } from './tts';

export const DEFAULT_SENTENCE = 'Thank you for calling the {word} State Government Citizen Contact Centre.';
export const DEFAULT_HAUSA_SENTENCE = 'Ta yaya zan iya {word} yau?';
const LINK_SECONDS = 12 * 3600;

export interface TakeRequest {
  word: string;
  spellings: string[];
  sentence: string;
  /** Render in the Hausa voice (Amina) instead of the assistant voices. */
  hausa: boolean;
}

/** `Plateau "Plah-toe" "Plah toe" --sentence "…{word}…"` → what to render. Throws on a bad request. */
export function parseTakeArgs(argv: string[]): TakeRequest {
  const args = [...argv];
  const h = args.indexOf('--hausa');
  const hausa = h >= 0;
  if (hausa) args.splice(h, 1);
  let sentence = hausa ? DEFAULT_HAUSA_SENTENCE : DEFAULT_SENTENCE;
  const at = args.indexOf('--sentence');
  if (at >= 0) {
    sentence = args[at + 1] ?? '';
    args.splice(at, 2);
  }
  const [word, ...spellings] = args.map((a) => a.trim()).filter(Boolean);
  if (!word || !spellings.length) {
    throw new Error('Usage: node apps/api/dist/voice-local/pronunciation-takes.js <word> <spelling> [spelling…] [--sentence "…{word}…"] [--hausa]');
  }
  if (!sentence.includes('{word}')) throw new Error('The --sentence must contain {word}, where the word is said.');
  return { word, spellings, sentence, hausa };
}

/** The texts to render: the word as written first, then each spelling. */
export function takeTexts(req: TakeRequest): Array<{ label: string; text: string }> {
  return [req.word, ...req.spellings].map((w, i) => ({
    label: i === 0 ? `as written: ${w}` : `spelled: ${w}`,
    text: req.sentence.split('{word}').join(w),
  }));
}

/** Render every take in every voice, store it, and return a listening link for each. */
export async function renderTakes(
  req: TakeRequest,
  voices: Array<{ name: string; engine: SpeechEngine }>,
  store: { upload: (name: string, wav: Buffer) => Promise<string>; link: (path: string) => Promise<string> },
): Promise<Array<{ voice: string; label: string; link: string }>> {
  const out: Array<{ voice: string; label: string; link: string }> = [];
  const stamp = new Date().toISOString().replace(/[^0-9]/g, '').slice(0, 14);
  for (const v of voices) {
    for (const [i, t] of takeTexts(req).entries()) {
      const pcm = await v.engine.synthesize(t.text);
      const path = await store.upload(`${stamp}-${v.name}-${i}.wav`, wavFile(pcm));
      out.push({ voice: v.name, label: t.label, link: await store.link(path) });
    }
  }
  return out;
}

/** The voices to render in: the Hausa voice alone with --hausa, else the line's assistant voices. */
export function takeVoices(
  req: TakeRequest,
  env: { assistant: (gender: 'male' | 'female') => SpeechEngine | null; hausa: () => SpeechEngine | null } = { assistant: assistantTtsFromEnv, hausa: hausaTtsFromEnv },
): Array<{ name: string; engine: SpeechEngine }> {
  if (req.hausa) {
    const engine = env.hausa();
    if (!engine) throw new Error('The Hausa voice is not configured on this server (SPITCH_API_KEY).');
    return [{ name: `${engine.name}-${(engine as any).voice ?? 'hausa'}`, engine }];
  }
  const voices: Array<{ name: string; engine: SpeechEngine }> = [];
  for (const gender of ['male', 'female'] as const) {
    const engine = env.assistant(gender);
    if (!engine) continue;
    const name = `${engine.name}-${(engine as any).voice ?? gender}`;
    if (!voices.some((v) => v.name === name)) voices.push({ name, engine });
  }
  return voices;
}

async function main() {
  const req = parseTakeArgs(process.argv.slice(2));
  const voices = takeVoices(req);
  if (!voices.length) throw new Error('No voice is configured on this server (LOCAL_VOICE_TTS_PROVIDER and its key).');
  const takes = await renderTakes(req, voices, {
    upload: (name, wav) => uploadObject(CALL_RECORDING_BUCKET, 'pronunciation-takes', name, wav, 'audio/wav'),
    link: (path) => signedUrl(CALL_RECORDING_BUCKET, path, LINK_SECONDS),
  });
  console.log(`"${req.sentence.split('{word}').join(req.word)}" — open each link to listen (valid 12 hours):\n`);
  for (const t of takes) console.log(`  ${t.voice.padEnd(14)} ${t.label.padEnd(24)} ${t.link}`);
  if (req.hausa) {
    console.log('\nHausa spellings are set in the code (pronounce.ts), not in server.env: say which take sounds right, and it is changed there.');
  } else {
    console.log(`\nThen set the one that sounds right in server.env, e.g. LOCAL_VOICE_PRONOUNCE="${req.word}=${req.spellings[0]}", and restart the api.`);
  }
}

if (require.main === module) {
  main().catch((e) => {
    console.error(e?.message ?? e);
    process.exit(1);
  });
}
