import { mergeHybridResults, relevantPassage } from '../src/agent-tools/relevant-passage';

// Shaped like the "Master Leadership Directory" a live call retrieved. The old
// tool returned its first 500 characters (Agriculture) for every question, and
// the model invented the rest.
const DIRECTORY = [
  'Plateau State Government — Master Leadership Directory & Executive Council',
  'Complete listing of current Commissioners, Directors-General, Chairmen, and executive heads of all 58 MDAs.',
  'MARD — Ministry of Agriculture and Natural Resources: Commissioner: Hon. A. Example',
  '  - Former Leadership: Commissioner: Dr. B. Example (2019 – 2023)',
  'MOH — Ministry of Health: Commissioner: Hon. C. Example',
  'PLHA — Plateau State House of Assembly: Speaker: Rt. Hon. D. Example',
  'MOE — Ministry of Education: Commissioner: Hon. E. Example',
].join('\n');

describe('search-knowledge returns the passage that answers the question', () => {
  it('finds the Speaker line, not the first entry of the document', () => {
    const p = relevantPassage([DIRECTORY], 'current Speaker of Plateau State House of Assembly')!;
    expect(p).toContain('Speaker: Rt. Hon. D. Example');
    expect(p).not.toContain('Agriculture');
  });

  it('finds a named ministry', () => {
    const p = relevantPassage([DIRECTORY], 'Who is the Commissioner for Health?')!;
    expect(p).toContain('Hon. C. Example');
  });

  it('returns NOTHING when no line answers, so the agent says it does not know', () => {
    expect(relevantPassage([DIRECTORY], 'tender for the Jos ring road')).toBeNull();
  });

  it('stays within its budget', () => {
    const long = Array.from({ length: 200 }, (_, i) => `Ministry of Health annex ${i}: Commissioner office line`).join('\n');
    expect(relevantPassage([long], 'Ministry of Health commissioner', 400)!.length).toBeLessThanOrEqual(400);
  });

  it('a question word inside a name ("What CAN I do…", the Christian Association of Nigeria, CAN) does not narrow a lineup to one line', () => {
    const lineup = [
      '# December events in Jos',
      'Also known as: Christmas events in Jos',
      '- **1 December — Tree Lighting.** Venue: Jos.',
      '- **27 to 29 November — Unity Christmas Carols.** Venue: Du, Jos South. Organised by: the Christian Association of Nigeria (CAN).',
      '- **18 to 28 December — Jos Family Christmas Festival.** Venue: Jos.',
      '- **31 December — New Year Crossover.** Venue: Jos.',
    ].join('\n');
    const p = relevantPassage([lineup], 'What can I do in Jos this Christmas?', 4_000)!;
    for (const e of ['Tree Lighting', 'Unity Christmas Carols', 'Jos Family Christmas Festival', 'New Year Crossover']) expect(p).toContain(e);
  });

  it('keeps the entire section beneath a matching sub-heading for long conversational queries', () => {
    const multiSectionDoc = [
      'Plateau State Government Leadership & Assembly Guide',
      'Overview of executive and legislative officials.',
      'House of Assembly',
      'Speaker: Rt. Hon. Naanlong Daniel',
      'Current State Commissioners (Executive Council)',
      'Commissioner for Agriculture: Hon. Peter Nyam Gai',
      'Commissioner for Finance: Mrs. Grace Dongkum Shwarta',
      'Commissioner for Health: Dr. Nicholas Baamlong',
      'Commissioner for Information: Rt. Hon. Joyce Lohya Ramnap',
      'Local Government Chairmen',
      'Jos South: Hon. Silas Patrick Dung',
    ].join('\n');

    const p = relevantPassage(
      [multiSectionDoc],
      'Give me 10 names of serving commissioners and their ministries in Plateau State',
      4_000,
    )!;
    expect(p).not.toBeNull();
    expect(p).toContain('Hon. Peter Nyam Gai');
    expect(p).toContain('Mrs. Grace Dongkum Shwarta');
    expect(p).toContain("Dr. Nicholas Baamlong");
    expect(p).toContain('Rt. Hon. Joyce Lohya Ramnap');
    expect(p).not.toContain('Silas Patrick Dung');
  });

  it('merges Qdrant vector hits and Postgres keyword rescue hits via Reciprocal Rank Fusion', () => {
    const vectorHits = [
      { documentId: 'doc-a', content: 'General overview', score: 0.72 },
      { documentId: 'doc-b', content: 'Commissioners list', score: 0.68 },
    ];
    const keywordHits = [
      { documentId: 'doc-b', content: 'Commissioners list', score: 3.5 },
      { documentId: 'doc-c', content: 'Exact acronym match', score: 2.0 },
    ];
    const merged = mergeHybridResults(vectorHits, keywordHits, 5);
    expect(merged.map((m) => m.documentId)).toEqual(['doc-b', 'doc-a', 'doc-c']);
  });
});
