import { useState } from 'react';
import { fmtDateTime } from '../lib/format';

export interface ProgressPoint { id: string; measure: string; score: number; recordedBy: string; recordedAt: string; note?: string | null }

export const measureLabel: Record<string, string> = { mood: 'حال کلی', anxiety: 'اضطراب', sleep: 'کیفیت خواب', stress: 'استرس' };
const fa = (n: number) => new Intl.NumberFormat('fa-IR').format(n);

// One series: one hue (validated: lightness, chroma ≥ 0.10, ≥ 3:1 on white). No legend; the title names it.
const SERIES = '#00897b';
const W = 320, H = 150, PAD = { l: 28, r: 12, t: 12, b: 22 };

/** 0–10 scores over time for one measure, with hover tooltip and a table view. Time runs left → right. */
export function ProgressChart({ points, measure }: { points: ProgressPoint[]; measure: string }) {
  const [hover, setHover] = useState<number | null>(null);
  const pts = points.filter((p) => p.measure === measure);
  if (pts.length === 0) return <p className="muted small">هنوز ثبتی برای «{measureLabel[measure]}» نیست.</p>;
  const t0 = new Date(pts[0]!.recordedAt).getTime();
  const t1 = new Date(pts[pts.length - 1]!.recordedAt).getTime();
  const x = (iso: string) => pts.length === 1 ? (PAD.l + W - PAD.r) / 2
    : PAD.l + ((new Date(iso).getTime() - t0) / Math.max(1, t1 - t0)) * (W - PAD.l - PAD.r);
  const y = (v: number) => PAD.t + (1 - v / 10) * (H - PAD.t - PAD.b);
  const path = pts.map((p, i) => `${i ? 'L' : 'M'}${x(p.recordedAt).toFixed(1)},${y(p.score).toFixed(1)}`).join(' ');
  const h = hover === null ? null : pts[hover]!;
  const last = pts[pts.length - 1]!;

  function onMove(e: React.PointerEvent<SVGSVGElement>) {
    const r = e.currentTarget.getBoundingClientRect();
    const px = ((e.clientX - r.left) / r.width) * W;
    let best = 0;
    pts.forEach((p, i) => { if (Math.abs(x(p.recordedAt) - px) < Math.abs(x(pts[best]!.recordedAt) - px)) best = i; });
    setHover(best);
  }

  return (
    <figure className="chart">
      <div className="chart-plot" dir="ltr">
        <svg viewBox={`0 0 ${W} ${H}`} role="img" onPointerMove={onMove} onPointerLeave={() => setHover(null)}
          aria-label={`نمودار ${measureLabel[measure]}: ${fa(pts.length)} ثبت، آخرین مقدار ${fa(last.score)} از ۱۰`}>
          {[0, 5, 10].map((v) => (
            <g key={v}>
              <line x1={PAD.l} x2={W - PAD.r} y1={y(v)} y2={y(v)} stroke="var(--line)" strokeWidth={1} />
              <text x={PAD.l - 6} y={y(v) + 4} textAnchor="end" fontSize={10} fill="var(--muted)">{fa(v)}</text>
            </g>
          ))}
          {h && <line x1={x(h.recordedAt)} x2={x(h.recordedAt)} y1={PAD.t} y2={H - PAD.b} stroke="var(--muted)" strokeWidth={1} strokeDasharray="3 3" />}
          <path d={path} fill="none" stroke={SERIES} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />
          {pts.map((p, i) => (
            <circle key={p.id} cx={x(p.recordedAt)} cy={y(p.score)} r={hover === i ? 5 : 4} fill={SERIES} stroke="var(--surface)" strokeWidth={2} />
          ))}
          {/* Direct label on the latest point only. */}
          <text x={x(last.recordedAt)} y={y(last.score) - 9} textAnchor="middle" fontSize={11} fill="var(--ink)" fontWeight={600}>{fa(last.score)}</text>
        </svg>
        {h && (
          <div className="chart-tip" role="status" style={{
            left: `${(x(h.recordedAt) / W) * 100}%`,
            // Keep the tooltip inside the plot near the edges.
            transform: `translateX(${x(h.recordedAt) / W < 0.3 ? '0' : x(h.recordedAt) / W > 0.7 ? '-100%' : '-50%'})`,
          }}>
            <strong>{fa(h.score)} از ۱۰</strong>
            <span>{fmtDateTime(h.recordedAt)}</span>
            <span>{h.recordedBy === 'patient' ? 'ثبت مراجع' : 'ثبت درمانگر'}</span>
          </div>
        )}
      </div>
      <details>
        <summary className="small">نمایش جدول</summary>
        <table>
          <thead><tr><th>زمان</th><th>امتیاز</th><th>ثبت‌کننده</th></tr></thead>
          <tbody>{pts.map((p) => (
            <tr key={p.id}><td>{fmtDateTime(p.recordedAt)}</td><td>{fa(p.score)}</td><td>{p.recordedBy === 'patient' ? 'مراجع' : 'درمانگر'}</td></tr>
          ))}</tbody>
        </table>
      </details>
    </figure>
  );
}
