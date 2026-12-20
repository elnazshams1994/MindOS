/**
 * Rule-based crisis detection for patient messages (Phase 3, no AI).
 *
 * Deliberately sensitive: a false alarm costs the therapist a minute, a miss can cost much more.
 * It never replaces clinical judgement and never blocks the message. The alert stores only the
 * matched category names, never the text.
 */
export type CrisisCategory = 'suicidal_ideation' | 'self_harm' | 'harm_to_others';

/** Normalises Persian/Arabic variants, ZWNJ, diacritics and repeated spaces. */
export function normalizeFa(s: string): string {
  return s
    .replace(/[يى]/g, 'ی')
    .replace(/ك/g, 'ک')
    .replace(/[ً-ٰٟ]/g, '')
    .replace(/[‌‍‎‏]/g, ' ')
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

const ME = '(?:خودم|خودمو|خودم رو|خودم را)';
const WANT = '(?:می ?خوام|میخوام|می ?خواهم|دلم می ?خواد|دلم میخواد|تصمیم دارم|قصد دارم)';

const RULES: Record<CrisisCategory, RegExp[]> = {
  suicidal_ideation: [
    /خودکشی/,
    new RegExp(`${ME} ?(?:بکشم|می ?کشم|رو بکشم)`),
    new RegExp(`${WANT} ?(?:بمیرم|نباشم|تمومش کنم|زنده نباشم)`),
    /(?:کاش|ای کاش) (?:مرده بودم|بمیرم|نبودم|به دنیا نیومده بودم)/,
    /(?:به )?زندگی(?:م|مو|م رو) (?:تموم|پایان) (?:کنم|بدم|بدهم)/,
    /نمی ?(?:خوام|خواهم) (?:دیگه |دیگر )?زنده (?:باشم|بمونم|بمانم)/,
    /وصیت ?نامه/,
    /(?:همه|تمام|کل) (?:ی )?قرص ?(?:ها|هام|هامو)/,
    /\b(?:kill myself|suicid\w*|end my life|want to die)\b/,
  ],
  self_harm: [
    /خود ?زنی/,
    new RegExp(`(?:به )?${ME} (?:آسیب|صدمه) (?:بزنم|زدم|می ?زنم)`),
    /رگ ?(?:م|مو|م رو|دستم)? ?(?:رو )?(?:بزنم|زدم)/,
    new RegExp(`${ME} ?(?:زخمی|ببرم|بریدم)`),
    /\b(?:hurt myself|cut myself|self[- ]?harm)\b/,
  ],
  harm_to_others: [
    new RegExp(`${WANT} ?(?:بکشمش|اونو بکشم|او را بکشم|بکشمشون)`),
    /(?:بکشمش|بکشمشون)/,
    /(?:آسیب|صدمه) (?:بزنم|می ?زنم) به (?:او|اون|بچه|همسرم|شوهرم|زنم|مادرم|پدرم)/,
    /\b(?:kill (?:him|her|them))\b/,
  ],
};

export function detectCrisis(text: string): CrisisCategory[] {
  const t = normalizeFa(text);
  return (Object.keys(RULES) as CrisisCategory[]).filter((k) => RULES[k].some((re) => re.test(t)));
}

/** Emergency resources in Iran, shown to the patient immediately (and permanently in the messages screen). */
export const EMERGENCY_RESOURCES = [
  { label: 'اورژانس اجتماعی', phone: '123' },
  { label: 'صدای مشاور بهزیستی', phone: '1480' },
  { label: 'اورژانس پزشکی', phone: '115' },
  { label: 'پلیس', phone: '110' },
] as const;
