/**
 * The details of two records of one citizen, as one record.
 *
 * Until 23 Dec 2026 the merge kept only the older record's details and deleted
 * the newer row with its place, gender, name check and other number, and with
 * the name staff had corrected: the next call greeted the citizen by the old
 * wrong one.
 *
 * What staff checked wins; otherwise the record being kept wins and what it
 * lacks is filled in. Anything not used is kept under `metadata.mergedRecords`,
 * so a merge never destroys a detail.
 */
const NAME_KEYS = ['nameNeedsCheck', 'nameSource', 'nameCheckedAt', 'nameCheckedBy'];
const PLACE_COLUMNS = ['city', 'address', 'state'];
const PLACE_KEYS = ['community', 'ward', 'postalCode', 'previousLocation'];
const NUMBER_KEYS = ['alternativePhone', 'phoneConfirmedForFollowUp'];
const GENDER_KEYS = ['gender', 'genderSource'];
const COLUMNS = ['fullName', 'email', 'preferredLanguage', ...PLACE_COLUMNS];

const empty = (v) => v === null || v === undefined || (typeof v === 'string' && !v.trim());
const metaOf = (c) => (c.metadata && typeof c.metadata === 'object' && !Array.isArray(c.metadata) ? c.metadata : {});
const same = (a, b) => String(a).trim().toLowerCase() === String(b).trim().toLowerCase();

/** A name a person checked on Call Review. */
const staffChecked = (c) => metaOf(c).nameSource === 'staff' && !empty(c.fullName);

/** What to write on `survivor` when `loser` is merged into it. Pure. */
function mergedDetails(survivor, loser, isPlaceholder, now = new Date()) {
  const s = metaOf(survivor);
  const l = metaOf(loser);
  const row = Object.fromEntries(COLUMNS.map((k) => [k, survivor[k] ?? null]));
  // Everything else either record holds, the survivor's value first.
  const meta = { ...l, ...Object.fromEntries(Object.entries(s).filter(([k, v]) => !empty(v) || !(k in l))) };
  /** These keys belong together: all from one record, never half of each. */
  const takeKeys = (keys, from) => {
    for (const k of keys) {
      if (k in from) meta[k] = from[k];
      else delete meta[k];
    }
  };

  // The name, with whether it has been checked. Two checked ones: the later check.
  const loserCheckedLater = staffChecked(loser) && (!staffChecked(survivor) || String(l.nameCheckedAt ?? '') > String(s.nameCheckedAt ?? ''));
  const nameless = isPlaceholder(survivor.fullName) && !isPlaceholder(loser.fullName);
  const useLoserName = loserCheckedLater || (nameless && !staffChecked(survivor));
  if (useLoserName) row.fullName = loser.fullName;
  takeKeys(NAME_KEYS, useLoserName ? l : s);

  if (empty(row.email)) row.email = loser.email ?? null;
  if (empty(row.preferredLanguage)) row.preferredLanguage = loser.preferredLanguage ?? null;

  // The place, whole: one record's ward beside the other's LGA is a place that
  // does not exist. Filled in only where the two records do not disagree.
  const place = (c, m) => ({ ...Object.fromEntries(PLACE_COLUMNS.map((k) => [k, c[k]])), ...Object.fromEntries(PLACE_KEYS.map((k) => [k, m[k]])) });
  const mine = place(survivor, s);
  const theirs = place(loser, l);
  const where = ['city', 'state', 'community', 'ward'];
  const theyHaveOne = where.some((k) => !empty(theirs[k]));
  const disagree = where.some((k) => !empty(mine[k]) && !empty(theirs[k]) && !same(mine[k], theirs[k]));
  const theirsWins = disagree && loserCheckedLater && theyHaveOne;
  for (const k of [...PLACE_COLUMNS, ...PLACE_KEYS]) {
    const v = theirsWins ? theirs[k] : disagree || !empty(mine[k]) ? mine[k] : theirs[k];
    if (PLACE_COLUMNS.includes(k)) row[k] = v ?? null;
    else if (empty(v)) delete meta[k];
    else meta[k] = v;
  }

  takeKeys(NUMBER_KEYS, empty(s.alternativePhone) && (!empty(l.alternativePhone) || !('phoneConfirmedForFollowUp' in s)) ? l : s);

  // Staff over the caller's own words over a guess from the voice.
  const rank = (m) => (empty(m.gender) ? 0 : { staff: 3, caller: 2 }[m.genderSource] ?? 1);
  takeKeys(GENDER_KEYS, rank(l) > rank(s) ? l : s);

  const replaced = Object.fromEntries([...PLACE_COLUMNS, 'fullName'].filter((k) => !empty(survivor[k]) && row[k] !== survivor[k]).map((k) => [k, survivor[k]]));
  for (const k of [...NAME_KEYS, ...PLACE_KEYS, ...NUMBER_KEYS, ...GENDER_KEYS]) if (!empty(s[k]) && meta[k] !== s[k]) replaced[k] = s[k];
  const { mergedRecords: before = [], ...rest } = l;
  meta.mergedRecords = [
    ...(Array.isArray(s.mergedRecords) ? s.mergedRecords : []),
    ...(Array.isArray(before) ? before : []),
    {
      mergedAt: now.toISOString(),
      id: loser.id,
      phoneNumber: loser.phoneNumber,
      ...Object.fromEntries(COLUMNS.filter((k) => !empty(loser[k])).map((k) => [k, loser[k]])),
      ...(loser.tags?.length ? { tags: loser.tags } : {}),
      ...(Object.keys(rest).length ? { metadata: rest } : {}),
      ...(Object.keys(replaced).length ? { replaced } : {}),
    },
  ];
  return { ...row, tags: [...new Set([...(survivor.tags ?? []), ...(loser.tags ?? [])])], metadata: meta };
}

module.exports = { mergedDetails };
