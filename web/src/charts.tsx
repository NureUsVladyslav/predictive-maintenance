import type { Factor, PredictionRow } from "./api";

// Кольори — палітра Okabe–Ito (безпечна для дальтоніків): синій — збільшує ресурс, червоно-оранжевий — зменшує.
const BLUE = "#0072B2";
const ORANGE = "#D55E00";

/** Смуга 0–150 циклів: 90 % інтервал і точка прогнозу. */
export function IntervalBar({ value, low, high, threshold }: { value: number; low: number; high: number; threshold?: number }) {
  const max = Math.max(150, high + 5);
  const x = (v: number) => (Math.max(0, Math.min(v, max)) / max) * 100;
  return (
    <figure className="interval" aria-label={`Прогноз ${value} циклів, 90% інтервал від ${low} до ${high}`}>
      <svg viewBox="0 0 100 18" preserveAspectRatio="none" role="img">
        <rect x="0" y="7" width="100" height="4" rx="2" fill="var(--track)" />
        <rect x={x(low)} y="5" width={Math.max(0.8, x(high) - x(low))} height="8" rx="2" fill={BLUE} opacity="0.28" />
        {threshold !== undefined && <line x1={x(threshold)} x2={x(threshold)} y1="2" y2="16" stroke={ORANGE} strokeWidth="0.5" strokeDasharray="1.4 1" />}
        <circle cx={x(value)} cy="9" r="2.6" fill={BLUE} stroke="var(--surface)" strokeWidth="0.8" />
      </svg>
      <figcaption>
        <span>0</span>
        <span>
          90% інтервал: <strong>{low}–{high}</strong> циклів{threshold !== undefined && <> · <span style={{ color: ORANGE }}>┆</span> поріг наряду: {threshold}</>}
        </span>
        <span>{Math.round(max)}</span>
      </figcaption>
    </figure>
  );
}

/** Внесок кожного датчика в прогноз, у циклах: праворуч — збільшує залишковий ресурс, ліворуч — зменшує. */
export function FactorsChart({ factors }: { factors: Factor[] }) {
  const rows = [...factors].sort((a, b) => Math.abs(b.impact_cycles) - Math.abs(a.impact_cycles));
  const max = Math.max(1, ...rows.map((f) => Math.abs(f.impact_cycles)));
  return (
    <ul className="factors" aria-label="Головні чинники рішення">
      {rows.map((f) => {
        const w = (Math.abs(f.impact_cycles) / max) * 50;
        const positive = f.impact_cycles >= 0;
        return (
          <li key={f.sensor} title={f.label}>
            <div className="factor-name">
              <strong>{f.sensor}</strong> <span className="muted">{f.label.split(":")[0]}</span>
            </div>
            <svg viewBox="0 0 100 10" preserveAspectRatio="none" aria-hidden="true">
              <line x1="50" x2="50" y1="0" y2="10" stroke="var(--axis)" strokeWidth="0.4" />
              <rect x={positive ? 50 : 50 - w} y="1.5" width={Math.max(w, 0.6)} height="7" fill={positive ? BLUE : ORANGE} rx="1" />
            </svg>
            <div className="factor-value" style={{ color: positive ? BLUE : ORANGE }}>
              {positive ? "+" : "−"}{Math.abs(f.impact_cycles).toFixed(1)} цикл.
            </div>
          </li>
        );
      })}
      <li className="factor-legend small muted">
        <span style={{ color: ORANGE }}>◀ зменшує залишковий ресурс</span>
        <span style={{ color: BLUE }}>збільшує ▶</span>
      </li>
    </ul>
  );
}

/** Прогноз залишкового ресурсу за циклами (історія з ланцюга). Одна вісь, рівно один показник. */
export function TrendChart({ rows, threshold }: { rows: PredictionRow[]; threshold?: number }) {
  if (rows.length === 0) return null;
  const W = 520;
  const H = 170;
  const pad = { l: 36, r: 14, t: 12, b: 28 };
  const cycles = rows.map((r) => r.cycle);
  const minC = Math.min(...cycles);
  const maxC = Math.max(...cycles, minC + 1);
  const maxY = Math.max(130, ...rows.map((r) => r.remainingCycles));
  const x = (c: number) => pad.l + ((c - minC) / (maxC - minC)) * (W - pad.l - pad.r);
  const y = (v: number) => pad.t + (1 - v / maxY) * (H - pad.t - pad.b);
  const path = rows.map((r, i) => `${i ? "L" : "M"}${x(r.cycle).toFixed(1)},${y(r.remainingCycles).toFixed(1)}`).join(" ");
  const ticks = [0, 50, 100].filter((t) => t <= maxY);
  return (
    <figure className="trend">
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label="Графік прогнозованого залишкового ресурсу за циклами">
        {ticks.map((t) => (
          <g key={t}>
            <line x1={pad.l} x2={W - pad.r} y1={y(t)} y2={y(t)} stroke="var(--grid)" strokeWidth="1" />
            <text x={pad.l - 6} y={y(t) + 4} textAnchor="end" className="axis">{t}</text>
          </g>
        ))}
        {threshold !== undefined && (
          <g>
            <line x1={pad.l} x2={W - pad.r} y1={y(threshold)} y2={y(threshold)} stroke={ORANGE} strokeDasharray="5 4" strokeWidth="1.4" />
            <text x={W - pad.r} y={y(threshold) - 5} textAnchor="end" className="axis" fill={ORANGE}>поріг наряду {threshold}</text>
          </g>
        )}
        <path d={path} fill="none" stroke={BLUE} strokeWidth="2" />
        {rows.map((r) => (
          <circle key={r.cycle} cx={x(r.cycle)} cy={y(r.remainingCycles)} r="4" fill={BLUE} stroke="var(--surface)" strokeWidth="2">
            <title>{`Цикл ${r.cycle}: ${r.remainingCycles} циклів`}</title>
          </circle>
        ))}
        <text x={pad.l} y={H - 8} className="axis">цикл {minC}</text>
        <text x={W - pad.r} y={H - 8} textAnchor="end" className="axis">цикл {maxC}</text>
        <text x={pad.l - 30} y={pad.t + 2} className="axis">циклів</text>
      </svg>
    </figure>
  );
}
