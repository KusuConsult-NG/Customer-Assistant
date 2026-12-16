/**
 * The fillers (fillers.ts): the owner-approved lines, never repeated in a
 * call, the warm line never after distress, and a reply that does not open
 * with the same "Thank you." the filler has just said.
 */
import {
  ACK_LINES,
  ALL_FILLERS,
  ALL_HAUSA_FILLERS,
  ALL_PIDGIN_FILLERS,
  HAUSA_ACK_LINES,
  HAUSA_LOOKUP_LINES,
  HAUSA_WARM_LINES,
  LOOKUP_LINES,
  PIDGIN_ACK_LINES,
  PIDGIN_LOOKUP_LINES,
  PIDGIN_WARM_LINES,
  RECENT_BLOCK,
  WARM_LINES,
  ackPool,
  isCallerEnquiry,
  isDistress,
  lookupPool,
  pickFiller,
  withoutEchoedAck,
  thanksPool,
  agentAskedSomething,
} from '../src/voice-local/fillers';
import { isCacheable } from '../src/voice-local/tts';

describe('fillers', () => {
  it('the only lines played are thank-yous, from the approved lists, in each language (owner, 2 Dec 2026)', () => {
    for (const [lang, all] of [['en', ALL_FILLERS], ['ha', ALL_HAUSA_FILLERS], ['pcm', ALL_PIDGIN_FILLERS]] as const) {
      const pool = thanksPool(lang);
      expect(pool.length).toBeGreaterThan(0);
      for (const line of pool) {
        expect(all).toContain(line); // nothing new is said
        expect(line).toMatch(/thank you|na gode/i);
      }
    }
  });

  it('a reply is thanked only when the agent asked something and the caller is not making an enquiry', () => {
    expect(agentAskedSomething('Which ward is that in?')).toBe(true);
    expect(agentAskedSomething('Could you spell your name for me, please?  ')).toBe(true);
    expect(agentAskedSomething('Your report has been noted.')).toBe(false);
    expect(agentAskedSomething('')).toBe(false);
    expect(isCallerEnquiry('I also want to know the name of the Permanent Secretary of Youth and Sports.')).toBe(true);
    expect(isCallerEnquiry("And I want to find out about the governor's projects in Jos North.")).toBe(true);
    expect(isCallerEnquiry('But what about other school projects there,')).toBe(true);
    expect(isCallerEnquiry('Who is the Commissioner for Health?')).toBe(true);
    expect(isCallerEnquiry('Give me 10 names of commissioners')).toBe(true);
    expect(isCallerEnquiry('Zawan in Jos South.')).toBe(false);
    expect(isCallerEnquiry('I am calling about water supply.')).toBe(false);
    expect(isCallerEnquiry('Yes, that is correct.')).toBe(false);
    expect(withoutEchoedAck('Thank you for that information. May we use this number for follow-up?')).toBe(
      'May we use this number for follow-up?',
    );
    expect(withoutEchoedAck('Okay, thank you. Which community are you calling from?')).toBe(
      'Which community are you calling from?',
    );
  });

  it('are the lines the owner approved on 28 Nov 2026 (the three light-humour lines were removed)', () => {
    expect(ACK_LINES).toHaveLength(12);
    expect(WARM_LINES).toEqual(['Okay. You are in good hands, I promise.']);
    expect(LOOKUP_LINES).toHaveLength(5);
    expect(ALL_FILLERS.join(' ')).not.toMatch(/Jos traffic|Plateau air|Good things come/);
  });

  it('every line is at least two words, unique, and safe to keep on disk', () => {
    expect(new Set(ALL_FILLERS).size).toBe(ALL_FILLERS.length);
    for (const l of ALL_FILLERS) {
      expect(l.split(/\s+/).length).toBeGreaterThanOrEqual(2);
      expect(isCacheable(l)).toBe(true);
    }
  });

  it('never says the same line twice until every line has been said', () => {
    const said: string[] = [];
    let seed = 7;
    const random = () => ((seed = (seed * 9301 + 49297) % 233280) / 233280);
    for (let i = 0; i < ACK_LINES.length; i++) said.push(pickFiller(ACK_LINES, said, random)!);
    expect(new Set(said).size).toBe(ACK_LINES.length);
  });

  it('on a very long call: the line said longest ago, never one of the last five', () => {
    const said = [...ACK_LINES];
    for (let i = 0; i < 40; i++) {
      const next = pickFiller(ACK_LINES, said)!;
      expect(said.slice(-RECENT_BLOCK)).not.toContain(next);
      said.push(next);
    }
    // A pool no larger than the block has nothing left to say rather than repeat.
    const small = LOOKUP_LINES.slice(0, RECENT_BLOCK);
    expect(pickFiller(small, [...small])).toBeNull();
    expect(pickFiller([], [])).toBeNull();
  });

  it('chooses among the unused lines at random (not the same order on every call)', () => {
    expect(pickFiller(ACK_LINES, [], () => 0)).toBe(ACK_LINES[0]);
    expect(pickFiller(ACK_LINES, [], () => 0.999)).toBe(ACK_LINES[ACK_LINES.length - 1]);
    expect(pickFiller(ACK_LINES, [ACK_LINES[0]], () => 0)).toBe(ACK_LINES[1]);
  });

  it('the warm line only while the call is calm (English, Hausa, and Pidgin)', () => {
    expect(ackPool(true)).toEqual([...ACK_LINES, ...WARM_LINES]);
    expect(ackPool(false)).toEqual(ACK_LINES);
    expect(ackPool(true, 'ha')).toEqual([...HAUSA_ACK_LINES, ...HAUSA_WARM_LINES]);
    expect(ackPool(false, 'ha')).toEqual(HAUSA_ACK_LINES);
    expect(ackPool(true, 'pcm')).toEqual([...PIDGIN_ACK_LINES, ...PIDGIN_WARM_LINES]);
    expect(ackPool(false, 'pcm')).toEqual(PIDGIN_ACK_LINES);
    expect(lookupPool('en')).toEqual(LOOKUP_LINES);
    expect(lookupPool('ha')).toEqual(HAUSA_LOOKUP_LINES);
    expect(lookupPool('pcm')).toEqual(PIDGIN_LOOKUP_LINES);
    for (const l of [...ALL_HAUSA_FILLERS, ...ALL_PIDGIN_FILLERS]) {
      expect(l.split(/\s+/).length).toBeGreaterThanOrEqual(2);
      expect(isCacheable(l)).toBe(true);
    }
  });

  it('hears distress, and does not mistake ordinary words for it', () => {
    for (const t of [
      'There is a fire in our market',
      'My brother was attacked last night',
      'Someone died on the road',
      'my child is sick and the hospital refused us',
      'they kidnapped him',
      'please help me',
      'there was an accident at Bukuru',
      'The flood carried our houses',
      'I am scared',
      // Hausa distress / emergencies (including hooked letters)
      'Akwai gobara a kasuwa yanzu',
      'Wuta ta kama gidanmu',
      'Ambaliya ta tafi da gidajenmu',
      'Ɓarayi sun shigo gidanmu da daddare',
      'Akwai harbi a ƙauyenmu, ku taimaka',
      'An yi hatsari a kan titin Bukuru',
      'Sun yi garkuwa da mutane',
      'Yaro na yana da ciwo, mun je asibiti',
      'Wani ya mutu a hatsarin',
      // Nigerian Pidgin distress / emergencies
      'Bandits enter our village last night',
      'Ole don carry my motor go',
      'Big katakata dey happen for our area',
    ]) expect(isDistress(t)).toBe(true);
    for (const t of [
      'I want to know about the Jos Carnival',
      'My name is Amina Dachung',
      'Jos North, Naraguta B ward',
      'How do I pay my tax?',
      'the road to my village is bad',
      'Thank you very much',
      'I am calling about water supply',
      // Calm Hausa and Pidgin phrases must not trigger distress
      'No wahala, I just wan ask about market',
      'Sannu, ina son bayani kan ruwan sha a Jos South',
      'Barka da rana, sunana Musa',
      'Abeg I wan know how to pay my tax',
    ]) expect(isDistress(t)).toBe(false);
  });

  it('a reply after a filler does not open with the same thanks again, but keeps the caller\'s name', () => {
    expect(withoutEchoedAck('Thank you. Which ward is that in?')).toBe('Which ward is that in?');
    expect(withoutEchoedAck('Okay, so your complaint is about water supply.')).toBe('So your complaint is about water supply.');
    expect(withoutEchoedAck('Alright. Could you tell me your Local Government Area?')).toBe('Could you tell me your Local Government Area?');
    // A name after the thanks: kept whole by default, stripped after a thank-you filler when a question follows.
    expect(withoutEchoedAck('Thank you, Amina.')).toBe('Thank you, Amina.');
    expect(withoutEchoedAck('Thank you, Amina. Which ward?')).toBe('Thank you, Amina. Which ward?');
    expect(withoutEchoedAck('Thank you, Amina. Which community are you calling from?', { stripNameThanks: true })).toBe(
      'Which community are you calling from?',
    );
    expect(withoutEchoedAck('Thank you, Amina.', { stripNameThanks: true })).toBe('Thank you, Amina.');
    // Not an opening acknowledgement, or too little left: unchanged.
    expect(withoutEchoedAck('Thank you for calling the contact centre.')).toBe('Thank you for calling the contact centre.');
    expect(withoutEchoedAck('Thank you. Goodbye.')).toBe('Thank you. Goodbye.');
    expect(withoutEchoedAck('Which ward is that in?')).toBe('Which ward is that in?');
  });
});
