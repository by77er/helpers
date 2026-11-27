// The app's mark: two crossed orbits around a point (an agent, and the conversations it keeps). Line art in
// the current text colour, so it follows the theme.

export function Orbit({ size = 24, className }: { size?: number; className?: string }) {
  return (
    <svg className={className} width={size} height={size} viewBox="0 0 32 32" aria-hidden="true" focusable="false">
      <g fill="none" stroke="currentColor" strokeWidth={size > 48 ? 0.35 : 1.4}>
        <ellipse cx="16" cy="16" rx="11" ry="5.5" />
        <ellipse cx="16" cy="16" rx="5.5" ry="11" />
        {size > 48 && <circle cx="16" cy="16" r="14.5" strokeDasharray="0.6 1.4" />}
      </g>
      <circle cx="16" cy="16" r={size > 48 ? 1.2 : 2.4} fill="currentColor" />
    </svg>
  );
}
