/** Line symbols from psychology, one stroke width, two tones: the outline takes the text colour, the idea inside takes `--symbol-2`. */
const SYMBOLS = {
  // A head in profile with a thread winding inside it: the mind being looked at.
  mind: {
    a: 'M42 57v-9c6-4 10-11 10-19C52 17 43 8 31.500 8S12 16.500 12 28v1.500L7.500 38c-.7 1.300.1 2.500 1.500 2.500h3V46c0 3 2 5 5 5h6v6',
    b: 'M32 29.500c0-1.700 2.600-1.700 2.600.4 0 3.200-5.800 3.400-5.800-.7 0-5 9.600-5.300 9.600.8 0 7-13.400 7.200-13.400-1 0-9 17.200-9.300 17.200 1.200',
  },
  // A tangle that leaves as one clear line: what talking does to a worry.
  untangle: {
    a: 'M35 44c5 9 13 11 25 11',
    b: 'M35 44C24 52 6 46 6 29S22 6 34 10s14 20 5 28-26 4-26-8 13-17 23-11 7 19-3 21-15-8-11-15 13-5 13 2-7 9-10 5',
  },
  // Two people talking; one says a tangle, the other gives back a clear line: the conversation of therapy.
  talk: {
    a: 'M12 7h28c3 0 5 2 5 5v15c0 3-2 5-5 5H22l-8 7v-7h-2c-3 0-5-2-5-5V12c0-3 2-5 5-5zM51 24h1c3 0 5 2 5 5v16c0 3-2 5-5 5h-2v7l-8-7H29c-3 0-5-2-5-5v-7',
    b: 'M17 20c0-6 9-6 9 0s-7 5-5 0 12-7 13 0-8 5-6 0M32 42h17',
  },
  // A head with a seedling growing from it: change.
  growth: {
    a: 'M41 58v-7c5-3 8-8 8-14 0-9-7-15-16-15s-15 6-15 15v1l-3.500 6.500c-.6 1.100.1 2 1.300 2H18V50c0 2.500 1.500 4 4 4h5v4',
    b: 'M33 40V16M33 18c0-6 4-10 11-10 0 7-4 10-11 10zM33 24c0-5-4-8-10-8 0 5 4 8 10 8z',
  },
  // A notebook marked with psi, the letter that stands for psychology: practice between sessions.
  workbook: {
    a: 'M17 8h30c2.200 0 4 1.800 4 4v40c0 2.200-1.800 4-4 4H17c-2.200 0-4-1.800-4-4V12c0-2.200 1.800-4 4-4zM9 18h8M9 28h8M9 38h8M9 48h8',
    b: 'M34 19v27M29.500 46h9M24.500 22c0 9 2 14 9.500 14s9.500-5 9.500-14',
  },
  // The brain seen from above: therapy memory.
  brain: {
    a: 'M32 13c-3-5-11-5-13 1-6 0-9 6-6 11-5 3-5 11 0 14-2 6 3 11 8 10 2 5 9 5 11 0M32 13c3-5 11-5 13 1 6 0 9 6 6 11 5 3 5 11 0 14 2 6-3 11-8 10-2 5-9 5-11 0M32 13v36',
    b: 'M20 23c4-1 7 1 7 5M17 36c4-3 8-1 9 3M44 23c-4-1-7 1-7 5M47 36c-4-3-8-1-9 3',
  },
} as const;

export type SymbolName = keyof typeof SYMBOLS;

export function Symbol({ name, size = 56, className = '' }: { name: SymbolName; size?: number; className?: string }) {
  return (
    <svg className={`symbol ${className}`} width={size} height={size} viewBox="0 0 64 64" fill="none" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={SYMBOLS[name].a} stroke="currentColor" vectorEffect="non-scaling-stroke" /><path className="symbol-2" d={SYMBOLS[name].b} vectorEffect="non-scaling-stroke" />
    </svg>
  );
}
