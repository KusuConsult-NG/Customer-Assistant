import { useSyncExternalStore } from 'react';

export type Theme = 'light' | 'dark';

/**
 * The theme on screen now, for the few places that need colours in code
 * (charts). Reads the `dark` class the shell puts on <html>, the same thing
 * every `dark:` style follows, so a page can never disagree with the rest.
 *
 * Analytics used to read the saved choice itself and assume dark when there
 * was none, while the shell follows the computer's own setting: on a light
 * computer it showed dark boxes with words that could not be seen, until
 * someone pressed the switch (22 Dec 2026).
 */
export function useTheme(): Theme {
  return useSyncExternalStore(subscribe, read, () => 'light');
}

const read = (): Theme => (document.documentElement.classList.contains('dark') ? 'dark' : 'light');

function subscribe(changed: () => void) {
  const watch = new MutationObserver(changed);
  watch.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
  return () => watch.disconnect();
}
