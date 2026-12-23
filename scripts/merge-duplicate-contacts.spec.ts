/**
 * Merging two records of one citizen must not destroy what they were promised.
 *
 * ── What was wrong ──────────────────────────────────────────────────────────
 *
 * The merge moved a hand-written list of relations — lead, deal, ticket,
 * callLog, booking, reservation, note, selfieRequest — and then deleted the
 * duplicate. `CallbackRequest` was added to the schema later and never added
 * to that list.
 *
 * Every one of these relations is `onDelete: Cascade`, so a model missing from
 * the list is not left behind, it is DELETED. Merging a citizen recorded twice
 * therefore destroyed any callback the agency had promised them: the queue
 * lost the row, the dispatcher never rang, and nothing anywhere said so. A
 * tidy-up that quietly breaks a promise to a citizen is worse than the
 * duplicate it was cleaning up.
 *
 * The list is derived from Prisma's own datamodel now. This checks the
 * derivation against the schema file, so the next relation somebody adds is
 * covered without anybody remembering to come here.
 */
import { readFileSync } from 'fs';
import { join } from 'path';

const { contactRelationModels } = require('./lib/contact-relations');

/** Every model in schema.prisma that carries a contactId. */
function modelsWithAContact(): string[] {
  const schema = readFileSync(
    join(__dirname, '..', 'packages', 'database', 'prisma', 'schema.prisma'),
    'utf8'
  );
  const found: string[] = [];
  for (const match of schema.matchAll(/model (\w+) \{([\s\S]*?)\n\}/g)) {
    const [, name, body] = match;
    if (/^\s*contactId\s/m.test(body)) found.push(name[0].toLowerCase() + name.slice(1));
  }
  return found;
}

describe('what a contact merge moves', () => {
  const derived = contactRelationModels();
  const inSchema = modelsWithAContact();

  it('is reading a real schema', () => {
    // A matcher that finds nothing passes forever.
    expect(inSchema.length).toBeGreaterThan(5);
    expect(inSchema).toContain('booking');
  });

  it('covers every relation that hangs off a contact', () => {
    // `conversation` is handled separately — its unique constraint on
    // [organizationId, contactId, channel] means a straight reassign can
    // collide with a thread the survivor already has.
    const expected = inSchema.filter((m) => m !== 'conversation').sort();
    expect([...derived].sort()).toEqual(expected);
  });

  it('carries the promised callbacks that used to be deleted', () => {
    expect(derived).toContain('callbackRequest');
  });

  it('leaves conversations to the code that knows about the constraint', () => {
    expect(derived).not.toContain('conversation');
  });
});

describe('the details of the two records', () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { mergedDetails } = require('./lib/merge-contact-details');
  const placeholder = (n: string) => /^Caller \(/.test(n || '');
  const record = (over: Record<string, unknown> = {}) => ({
    id: 'x', phoneNumber: '+2348000000001', fullName: 'Older Name', email: null, city: null, address: null, state: null, preferredLanguage: null, tags: [], metadata: null, ...over,
  });
  const merge = (a: Record<string, unknown>, b: Record<string, unknown>) => mergedDetails(record({ id: 'old', ...a }), record({ id: 'new', ...b }), placeholder);
  const staff = { nameSource: 'staff', nameNeedsCheck: false, nameCheckedAt: '2026-12-21T10:00:00Z', nameCheckedBy: 'u1' };

  it('keeps the name staff checked, whichever record it is on', () => {
    const newer = merge({ metadata: { nameSource: 'agent', nameNeedsCheck: true } }, { fullName: 'Checked Name', metadata: staff });
    expect(newer.fullName).toBe('Checked Name');
    expect(newer.metadata).toMatchObject(staff);
    const older = merge({ fullName: 'Checked Name', metadata: staff }, { fullName: 'Other Name', metadata: { nameSource: 'agent', nameNeedsCheck: true } });
    expect(older.fullName).toBe('Checked Name');
    expect(older.metadata).toMatchObject(staff);
    const both = merge({ fullName: 'First Check', metadata: staff }, { fullName: 'Second Check', metadata: { ...staff, nameCheckedAt: '2026-12-22T10:00:00Z' } });
    expect(both.fullName).toBe('Second Check');
  });

  it('a real name replaces a placeholder, and its "needs checking" mark comes with it', () => {
    const m = merge({ fullName: 'Caller (···0001)' }, { fullName: 'Rantya', metadata: { nameNeedsCheck: true, nameSource: 'agent' } });
    expect(m.fullName).toBe('Rantya');
    expect(m.metadata.nameNeedsCheck).toBe(true);
    // A kept name does not inherit the other one's doubt.
    expect(merge({}, { fullName: 'Rantya', metadata: { nameNeedsCheck: true } }).metadata).not.toHaveProperty('nameNeedsCheck');
  });

  it('fills in every detail the older record lacks', () => {
    const m = merge(
      { tags: ['vip'], metadata: { occupation: '' } },
      { email: 'a@example.com', city: 'Jos South', address: 'Near the market', state: 'Plateau', preferredLanguage: 'ha', tags: ['vip', 'farmer'],
        metadata: { community: 'Rantya', ward: 'Gyel B', gender: 'female', genderSource: 'caller', alternativePhone: '+2348000000002', phoneConfirmedForFollowUp: false, occupation: 'Trader', previousLocation: 'Bukuru' } },
    );
    expect(m).toMatchObject({ email: 'a@example.com', city: 'Jos South', address: 'Near the market', state: 'Plateau', preferredLanguage: 'ha', tags: ['vip', 'farmer'] });
    expect(m.metadata).toMatchObject({ community: 'Rantya', ward: 'Gyel B', gender: 'female', genderSource: 'caller', alternativePhone: '+2348000000002', phoneConfirmedForFollowUp: false, occupation: 'Trader', previousLocation: 'Bukuru' });
  });

  it('never makes one place out of two', () => {
    const m = merge({ city: 'Mangu' }, { city: 'Jos South', metadata: { community: 'Rantya' } });
    expect(m.city).toBe('Mangu');
    expect(m.metadata).not.toHaveProperty('community');
    // The record staff corrected is right about the place as well.
    const checked = merge({ city: 'Mangu', metadata: { community: 'Halle' } }, { fullName: 'Checked Name', city: 'Jos South', metadata: { ...staff, community: 'Rantya' } });
    expect(checked).toMatchObject({ city: 'Jos South', metadata: { community: 'Rantya' } });
    expect(checked.metadata.mergedRecords[0].replaced).toMatchObject({ city: 'Mangu', community: 'Halle', fullName: 'Older Name' });
  });

  it('a gender staff set is not lost to one guessed from the voice', () => {
    const m = merge({ metadata: { gender: 'male', genderSource: 'voice' } }, { metadata: { gender: 'female', genderSource: 'staff' } });
    expect(m.metadata).toMatchObject({ gender: 'female', genderSource: 'staff' });
  });

  it('keeps what it did not use, through a second merge too', () => {
    const first = merge({ email: 'old@example.com' }, { fullName: 'Second Name', email: 'new@example.com', phoneNumber: '2348000000001' });
    expect(first.metadata.mergedRecords).toEqual([expect.objectContaining({ id: 'new', fullName: 'Second Name', email: 'new@example.com', phoneNumber: '2348000000001' })]);
    const second = mergedDetails(record({ ...first, id: 'old' }), record({ id: 'third', fullName: 'Third Name' }), placeholder);
    expect(second.metadata.mergedRecords.map((r: any) => r.fullName)).toEqual(['Second Name', 'Third Name']);
  });
});
