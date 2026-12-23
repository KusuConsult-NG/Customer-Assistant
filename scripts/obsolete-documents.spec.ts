/** facts:refresh deletes only documents we wrote ourselves, by exact title. */
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { obsoleteDocuments, stateDocuments } = require('./update-state-info-center.js');

describe('the documents facts:refresh deletes', () => {
  const where = obsoleteDocuments('o1');

  it('are named exactly, in this agency, and never one staff added', () => {
    expect(where).toEqual({ organizationId: 'o1', createdByUserId: null, title: { in: expect.any(Array) } });
    expect(where.title.in).not.toContain('MDA Directory 2027');
    for (const t of where.title.in) expect(typeof t).toBe('string');
  });

  it('are none of the documents the same run writes', () => {
    const written = stateDocuments().map((d: { title: string }) => d.title);
    expect(written.filter((t: string) => where.title.in.includes(t))).toEqual([]);
  });
});
