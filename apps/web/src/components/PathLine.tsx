import { Icon } from './Icon';

export interface PathStep { key: string; label: string; state: 'done' | 'now' | 'next' }

const W = 100, H = 40;
const waveY = (x: number) => H / 2 + Math.sin((x / W) * Math.PI * 2.2) * 11;

/**
 * The product's signature: the therapy path as one line, with real steps on it (sessions held, forms done).
 * Runs right to left. Solid up to the current step, dashed after it.
 */
export function PathLine({ steps, label }: { steps: PathStep[]; label: string }) {
  if (steps.length === 0) return null;
  const at = (i: number) => W - ((i + 0.5) * W) / steps.length;
  const now = steps.findIndex((s) => s.state === 'now');
  const reach = at(now === -1 ? steps.length - 1 : now);
  const draw = (from: number, to: number) => {
    const pts: string[] = [];
    for (let i = 0; i <= 40; i++) { const x = from + ((to - from) * i) / 40; pts.push(`${x.toFixed(2)},${waveY(x).toFixed(2)}`); }
    return pts.join(' ');
  };
  return (
    <div className="path">
      <svg className="path-line" viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" aria-hidden="true" focusable="false">
        <polyline className="ahead" points={draw(reach, 0)} />
        <polyline className="walked" points={draw(W, reach)} />
      </svg>
      <ol aria-label={label}>
        {steps.map((s, i) => (
          <li key={s.key} className={s.state} aria-current={s.state === 'now' ? 'step' : undefined}>
            <span className="node" style={{ top: `${waveY(at(i))}px`, right: `${W - at(i)}%` }} aria-hidden="true">{s.state === 'done' && <Icon name="check" size={12} />}</span>
            <span className="path-label">{s.label}{s.state === 'done' && <span className="visually-hidden"> (انجام شد)</span>}</span>
          </li>
        ))}
      </ol>
    </div>
  );
}
