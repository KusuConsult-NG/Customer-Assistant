/** What to call a member of staff: "Dr. Emeka Okafor" is greeted "Dr. Okafor", "Sarah Adebayo" is "Sarah". */
const TITLE = /^(mr|mrs|ms|miss|dr|prof|professor|engr|barr|barrister|arc|hon|honourable|chief|alhaji|alh|hajiya|haj|rev|pastor|sir|dame|amb|gen|col|maj|capt|sen)\.?$/i;

export function greetingName(fullName: string): string {
  const words = fullName.trim().split(/\s+/).filter(Boolean);
  if (words.length < 2 || !TITLE.test(words[0])) return words[0] ?? '';
  const last = words[words.length - 1];
  return TITLE.test(last) ? words.join(' ') : `${words[0]} ${last}`;
}
