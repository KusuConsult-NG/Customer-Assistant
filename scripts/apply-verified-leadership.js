/**
 * Apply data/verified-leadership.json to every place a leader's name lives.
 *
 *   npm run leadership:apply            report what would change
 *   npm run leadership:apply -- --apply write it
 *
 * The leadership records had drifted badly: most commissioners were the 2023
 * cabinet, two months after the August 2026 reshuffle, and some entries were
 * not names at all ("Dr. Cletus Bako / Dr. Agabus" as a Permanent Secretary).
 * Every name the platform states now comes from ONE table, each with the date
 * and source that confirmed it. An agency the table does not list has its
 * head's name REMOVED and is shown as not confirmed — the assistant then says
 * so and points the citizen to the office, rather than reading out a guess.
 *
 * The phone number of every office is applied the same way, from
 * data/official-contacts.json.
 *
 * Writes:
 *   - data/plateau-mdas-knowledge-base.json  currentLeadership and phones (the source the
 *     State documents and FAQs are built from)
 *   - data/mda-knowledge/<ABBR>-*.md         each agency's "Current Leadership"
 *   - the Leadership Directory, Master Citizen Guide and Services Guide: every
 *     line in them that names an office-holder, and the table of local
 *     government chairmen (data/plateau-lga-leadership.json)
 *
 * Past leadership is NOT touched: it is history, not who to call today, and
 * this pass did not verify it.
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const VERIFIED_PATH = path.join(ROOT, 'data', 'verified-leadership.json');
const CATALOG_PATH = path.join(ROOT, 'data', 'plateau-mdas-knowledge-base.json');
const MD_DIR = path.join(ROOT, 'data', 'mda-knowledge');
const DIRECTORY_MD = path.join(MD_DIR, 'Plateau-State-House-of-Assembly-and-Government-Leadership.md');
const GUIDE_MD = path.join(MD_DIR, 'Plateau-State-Master-Citizen-Guide.md');

const NOT_CONFIRMED =
  "The current head's name is not confirmed in our records. Please confirm with the office before relying on any name.";

function loadVerified() {
  const v = JSON.parse(fs.readFileSync(VERIFIED_PATH, 'utf8'));
  // An officer who also heads an agency is written once, there.
  const written = ({ sameAs, ...o }) => {
    if (!sameAs) return o;
    const { name, asOf, source } = v.leaders[sameAs];
    return { ...o, name, asOf, source };
  };
  v.principalOfficers = v.principalOfficers.map(written);
  v.institutionHeads = v.institutionHeads.map(written);
  return v;
}

/** Phone numbers of offices: one record, like the names. */
const CONTACTS_PATH = path.join(ROOT, 'data', 'official-contacts.json');
const loadContacts = () => JSON.parse(fs.readFileSync(CONTACTS_PATH, 'utf8'));
const NO_PHONE = 'No phone number is published for this office. The Citizen Contact Centre can take the request and pass it on.';
/** "+2348031230301" as it is written in the Services Guide: 08031230301. */
const localPhone = (n) => String(n).replace(/\D/g, '').replace(/^234/, '0');

const LGA_PATH = path.join(ROOT, 'data', 'plateau-lga-leadership.json');
const SERVICES_MD = path.join(MD_DIR, 'Plateau-State-Supplemental-Services-Guide.md');

/** "Name (as of Month Year)", or the not-confirmed sentence. */
const named = (o) => (o && o.name ? `${o.name}${o.asOf ? ` (as of ${o.asOf})` : ''}` : NOT_CONFIRMED);

/** Replace exactly one place in a document; a line that has moved must fail loudly, not stay old. */
function replaceOnce(text, pattern, next) {
  if (!pattern.test(text)) throw new Error(`Not found, so it could not be kept up to date: ${pattern}`);
  return text.replace(pattern, next);
}

/** The currentLeadership record for one agency, from the verified table. */
function leadershipFor(agency, verified) {
  const v = verified.leaders[agency.abbreviation];
  if (!v) {
    const old = agency.currentLeadership || {};
    return { position: old.position || 'Head of agency', name: null, unconfirmed: true };
  }
  const out = { position: v.position, name: v.name, asOf: v.asOf };
  if (v.permanentSecretary) {
    out.permanentSecretary = v.permanentSecretary.name;
    out.permanentSecretaryAsOf = v.permanentSecretary.asOf;
  }
  return out;
}

/**
 * The "Current Leadership" lines of an agency document. Shared with
 * update-state-info-center.js, so the indexed documents and the files here
 * cannot say different things.
 */
function leadershipLines(cur) {
  if (!cur) return [];
  if (cur.unconfirmed || !cur.name) {
    return ['## Current Leadership', `- **${cur.position || 'Head of agency'}**: ${NOT_CONFIRMED}`, ''];
  }
  const who = [cur.title, cur.name].filter(Boolean).join(' ').trim();
  const lines = ['## Current Leadership', `- **${cur.position || 'Head of agency'}**: ${who}${cur.asOf ? ` (as of ${cur.asOf})` : ''}`];
  if (cur.permanentSecretary) {
    lines.push(`- **Permanent Secretary**: ${cur.permanentSecretary}${cur.permanentSecretaryAsOf ? ` (as of ${cur.permanentSecretaryAsOf})` : ''}`);
  }
  lines.push('');
  return lines;
}

/** Replace the block that starts with `heading` and runs to the next "## " or "---". */
function replaceSection(text, heading, newBlock) {
  const start = text.indexOf(heading);
  if (start < 0) return null;
  const after = text.slice(start + heading.length);
  const m = /\n(?=## |---)/.exec(after);
  const end = m ? start + heading.length + m.index + 1 : text.length;
  return text.slice(0, start) + newBlock.trimEnd() + '\n\n' + text.slice(end);
}

function commissionerLines(verified) {
  return Object.entries(verified.leaders)
    .filter(([, v]) => /^Commissioner|^Attorney-General/.test(v.position))
    .map(([, v]) => `- **${v.position}**: ${v.name} (as of ${v.asOf})`)
    .sort();
}

function agencyHeadLines(verified, catalog) {
  const byAbbr = new Map(catalog.map((a) => [a.abbreviation, a]));
  return Object.entries(verified.leaders)
    .filter(([, v]) => !/^Commissioner|^Attorney-General/.test(v.position))
    .map(([abbr, v]) => {
      const name = byAbbr.get(abbr)?.name || abbr;
      return `- **${v.position}, ${name} (${abbr})**: ${v.name} (as of ${v.asOf})`;
    });
}

function principalLines(verified) {
  return verified.principalOfficers.map((p) => `- **${p.position}**: ${p.name}${p.asOf ? ` (as of ${p.asOf})` : ''}.`);
}

function rewriteDirectory(text, verified, catalog) {
  const note =
    `Names below are confirmed by published sources dated 2025-2026 (checked ${verified.checkedOn}). ` +
    `Where an agency is not listed, its head's name is not confirmed in our records.`;
  let out = text;
  out = replaceSection(out, '## Executive Arm — Principal Officers', ['## Executive Arm — Principal Officers', ...principalLines(verified)].join('\n')) ?? out;
  out = replaceSection(out, '## Key Executive Agencies and Parastatals', ['## Key Executive Agencies and Parastatals', note, ...agencyHeadLines(verified, catalog)].join('\n')) ?? out;
  out = replaceSection(out, '## Current State Commissioners (Executive Council)', [
    '## Current State Commissioners (Executive Council)',
    `After the August 2026 cabinet reshuffle. ${note}`,
    ...commissionerLines(verified),
  ].join('\n')) ?? out;
  return out;
}

function rewriteGuide(text, verified) {
  const heading = '## 1. Executive Leadership of Plateau State ("The Time is Now" Administration)';
  const lines = [heading, ...principalLines(verified)];
  const plaschema = verified.leaders.PLASCHEMA;
  if (plaschema) lines.push(`- **Director-General, PLASCHEMA**: ${plaschema.name} (as of ${plaschema.asOf}).`);
  let out = replaceSection(text, heading, lines.join('\n')) ?? text;
  out = out.replace(/- \*\*Current DG\*\*: [^\n]*/, plaschema ? `- **Current DG**: ${plaschema.name} (as of ${plaschema.asOf}).` : `- **Current DG**: ${NOT_CONFIRMED}`);
  out = replaceOnce(out, /(## 7\. Revenue[^\n]*\n- \*\*Executive Chairman\*\*: )[^\n]*/, (_, before) => `${before}${named(verified.leaders.PSIRS)}.`);
  for (const h of verified.institutionHeads) {
    const line = new RegExp(`(\\*\\*${h.position}\\*\\*: )[^\\n]*`);
    out = replaceOnce(out, line, (_, before) => `${before}${h.name ? `${named(h)}.` : NOT_CONFIRMED}`);
  }
  return out;
}

/** The ministry and agency rows of the Services Guide's contact table. */
const CONTACT_ROWS = {
  'Ministry of Finance': 'MOF', 'Ministry of Health': 'MOH', 'Ministry of Education': 'MoE', 'Ministry of Agriculture': 'MARD',
  'Ministry of Works': 'MOW', PLASCHEMA: 'PLASCHEMA', PSIRS: 'PSIRS',
};

function rewriteServices(text, verified, lgas, catalog) {
  const officer = (position) => verified.principalOfficers.find((o) => o.position.startsWith(position));
  const chairmen = lgas.lgas.map(({ lga, chairman }) => {
    const seat = new RegExp(`^\\| ${lga} \\|[^|]*\\| ([^|]+) \\|`, 'm').exec(text);
    if (!seat) throw new Error(`The Services Guide has no row for ${lga}`);
    return `| ${lga} | ${chairman.title} ${chairman.name} (since ${chairman.since}) | ${seat[1]} |`;
  });
  let out = replaceSection(text, /## 3\. LGA Chairmen[^\n]*/.exec(text)[0], [
    '## 3. LGA Chairmen / Executive Chairmen',
    '',
    `> Elected in the local government elections of October 2024. Source: ${lgas.source}.`,
    '',
    '| LGA | Executive Chairman | Headquarters |',
    '|---|---|---|',
    ...chairmen,
  ].join('\n'));
  for (const [row, abbr] of Object.entries(CONTACT_ROWS)) {
    out = replaceOnce(out, new RegExp(`^\\| ${row} \\|.*$`, 'm'), () => {
      const { phones, email } = catalog.find((a) => a.abbreviation === abbr).contact;
      return `| ${row} | ${named(verified.leaders[abbr])} | ${phones.map(localPhone).join(', ') || 'Not published'} | ${email || 'Not published'} |`;
    });
  }
  out = replaceOnce(out, /(\*\*Executive Chairman\*\*: )[^\n]*/, (_, a) => `${a}${named(verified.leaders.PSIRS)}  `);
  out = replaceOnce(out, /(\*\*Commissioner\*\*: )[^\n]*/, (_, a) => `${a}${named(verified.leaders.MLSTP)}  `);
  out = replaceOnce(out, /(\*\*Director-General\*\*: )[^\n]*/, (_, a) => `${a}${named(verified.leaders.PICTDA)}  `);
  const answer = (question, words) => { out = replaceOnce(out, new RegExp(`(\\*\\*Q: ${question}\\*\\*  \\nA: )[^\\n]*`), (_, a) => a + words); };
  answer('Who is the current Governor of Plateau State\\?', `${officer('Executive Governor').name}, sworn in on 29 May 2023. The Deputy Governor is ${officer('Deputy Governor').name}.`);
  answer('Who is the Speaker of the Plateau State House of Assembly\\?', `${officer('Speaker').name}, elected Speaker on July 2, 2025, succeeding the former Speaker, Hon. Gabriel Dewan.`);
  answer('What is the DG of PLASCHEMA\\?', `${named(verified.leaders.PLASCHEMA)} is the Director-General of PLASCHEMA.`);
  return out;
}

function agencyMdFile(abbr) {
  const prefix = `${abbr.replace(/[&\s]/g, '-')}-`;
  return fs.readdirSync(MD_DIR).find((f) => f.startsWith(prefix) && f.endsWith('.md')) || null;
}

/**
 * Every file that does not say what the records say, with what it should say:
 * [path, content]. Empty when all is up to date, which CI requires
 * (official-facts.spec.ts).
 */
function plannedWrites() {
  const verified = loadVerified();
  const catalog = JSON.parse(fs.readFileSync(CATALOG_PATH, 'utf8'));
  const unknown = Object.keys(verified.leaders).filter((abbr) => !catalog.some((a) => a.abbreviation === abbr));
  if (unknown.length) throw new Error(`verified-leadership.json names agencies not in the catalogue: ${unknown.join(', ')}`);

  const { offices } = loadContacts();
  const stray = Object.keys(offices).filter((abbr) => !catalog.some((a) => a.abbreviation === abbr));
  if (stray.length) throw new Error(`official-contacts.json names agencies not in the catalogue: ${stray.join(', ')}`);

  const writes = [];
  for (const agency of catalog) {
    agency.currentLeadership = leadershipFor(agency, verified);
    agency.contact.phones = offices[agency.abbreviation]?.phones ?? [];
    const file = agencyMdFile(agency.abbreviation);
    if (file) {
      const p = path.join(MD_DIR, file);
      const after = replaceSection(fs.readFileSync(p, 'utf8'), '## Current Leadership', leadershipLines(agency.currentLeadership).join('\n'));
      if (after) {
        writes.push([p, replaceOnce(after, /^- \*\*Phone\*\*: .*$/m, () => `- **Phone**: ${agency.contact.phones.join(', ') || NO_PHONE}`)]);
      }
    }
  }
  const read = (p) => fs.readFileSync(p, 'utf8');
  writes.push([CATALOG_PATH, JSON.stringify(catalog, null, 2) + '\n']);
  writes.push([DIRECTORY_MD, rewriteDirectory(read(DIRECTORY_MD), verified, catalog)]);
  writes.push([GUIDE_MD, rewriteGuide(read(GUIDE_MD), verified)]);
  writes.push([SERVICES_MD, rewriteServices(read(SERVICES_MD), verified, JSON.parse(read(LGA_PATH)), catalog)]);
  return writes.filter(([p, content]) => read(p) !== content);
}

function main() {
  const writes = plannedWrites();
  console.log(writes.length ? 'Not what the records say:' : 'Every file says what the records say.');
  for (const [p] of writes) console.log(`  ${path.relative(ROOT, p)}`);
  if (!writes.length) return;
  if (!process.argv.includes('--apply')) {
    console.log('Report only. Re-run with --apply to write.');
    return;
  }
  for (const [p, content] of writes) fs.writeFileSync(p, content);
  console.log('Written.');
}

module.exports = { plannedWrites, loadContacts, NO_PHONE, leadershipFor, leadershipLines, replaceSection, NOT_CONFIRMED, loadVerified };

if (require.main === module) main();
