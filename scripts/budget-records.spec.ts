import * as fs from 'fs';
import * as path from 'path';

const data = path.join(__dirname, '..', 'data');
const doc = fs.readFileSync(path.join(data, 'mda-knowledge', 'Plateau-State-Budget-and-Financial-Intelligence.md'), 'utf8');
const years = JSON.parse(fs.readFileSync(path.join(data, 'plateau-state-budget-data.json'), 'utf8')).fiscalYears;
const year = (y: number) => years.find((f: any) => f.year === y);
const { STATE_PERSONA_PROMPT } = require('./update-state-info-center.js');

describe('the budget records callers are answered from', () => {
  it('compares 2026 with the 2025 budget as revised by its supplementary budget', () => {
    expect(((817.51 / 609.17 - 1) * 100).toFixed(1)).toBe('34.2');
    for (const text of [doc, JSON.stringify(year(2026))]) {
      expect(text).toContain('+34.2%');
      expect(text).toContain('₦609.17 billion');
      expect(text).not.toContain('74.5');
    }
  });

  it('gives 2025 as approved and as revised, and its breakdown only as the proposal', () => {
    expect(year(2025).totalBudget).toBe(499_450_000_000);
    const section = doc.split(/\n## /).find((s) => s.startsWith('2025'))!;
    expect(section).toMatch(/₦499\.45 billion.*as approved/);
    expect(section).toMatch(/always say these are proposed figures/);
    for (const text of [doc, JSON.stringify(years), STATE_PERSONA_PROMPT]) expect(text).not.toMatch(/468[.,]4|₦68\.9|₦92\.45/);
  });

  it('names the current Commissioner, as the verified record does', () => {
    const now = JSON.stringify(JSON.parse(fs.readFileSync(path.join(data, 'verified-leadership.json'), 'utf8')));
    expect(now).toContain('Ishaku Maren Yobo');
    for (const text of [doc, fs.readFileSync(path.join(data, 'plateau-state-budget-data.json'), 'utf8')]) {
      expect(text).toContain('Hon. Ishaku Maren Yobo');
      expect(text).not.toContain('Dawam');
    }
  });

  it('never presents the 2027 budget as law: proposed, passed by the Assembly, signature not confirmed', () => {
    const section = doc.split(/\n## /).find((s) => s.startsWith('2027'))!;
    for (const text of [section, JSON.stringify(year(2027))]) {
      expect(text).toContain('₦708,635,230,928');
      expect(text).toContain('₦756,671,391,910');
      expect(text).toMatch(/signature (is|has) not (been )?confirmed/i);
      expect(text).not.toMatch(/signed into law by|assented by/);
    }
    expect(year(2027).status).not.toMatch(/Approved|Law/);
    const line = STATE_PERSONA_PROMPT.split('\n').find((l: string) => l.startsWith('5. Budget'))!;
    expect(line).toMatch(/34\.2% over the 2025 budget as revised to ₦609\.17B/);
    expect(line).toMatch(/2027 .*₦708\.64B.*₦756\.67B.*not confirmed/);
  });
});
