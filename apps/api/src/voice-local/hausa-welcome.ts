import * as fs from 'fs';
import * as path from 'path';
import { wavToSlin8k } from './pcm';

/**
 * The Hausa welcome, recorded by the owner in the Amina voice (29 Nov 2026):
 * `data/voice-assets/hausa/welcome.wav`. A caller who chooses Hausa hears this
 * recording instead of a clip synthesised on the call. Its words are
 * `welcomeFor('ha')`, which is what the transcript and the model see.
 */
export const HAUSA_WELCOME_FILE = 'welcome.wav';

/** Where `data/voice-assets/hausa` is: dev (`apps/api`), tests, and Docker (`/app`). */
export function hausaWelcomeDir(): string | null {
  const candidates = [
    process.env.HAUSA_AUDIO_DIR?.trim(),
    path.resolve(process.cwd(), 'data/voice-assets/hausa'),
    path.resolve(process.cwd(), '../../data/voice-assets/hausa'),
    path.resolve(__dirname, '../../../../data/voice-assets/hausa'),
    path.resolve(__dirname, '../../../../../data/voice-assets/hausa'),
  ].filter(Boolean) as string[];
  return candidates.find((dir) => fs.existsSync(path.join(dir, HAUSA_WELCOME_FILE))) ?? null;
}

let loaded: { audio: Buffer | null } | null = null;

/** The recording as 8 kHz slin, read once; null when the file is not there (the welcome is then synthesised). */
export function hausaWelcomeRecording(): Buffer | null {
  if (!loaded) {
    const dir = hausaWelcomeDir();
    loaded = { audio: dir ? wavToSlin8k(fs.readFileSync(path.join(dir, HAUSA_WELCOME_FILE))) : null };
  }
  return loaded.audio;
}

/** Tests only. */
export function resetHausaWelcomeRecording(): void {
  loaded = null;
}
