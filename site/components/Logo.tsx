/**
 * Two overlapping discs: the solid one is what you spent, the translucent one what it returned,
 * and the lens where they cross is the part Metermark measures. `currentColor` drives both, so
 * the mark inverts with the theme without a second asset — see .brand-mark in globals.css.
 */
export function Logo({ size = 28, className }: { size?: number; className?: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" aria-hidden="true" focusable="false" className={className}>
      <circle cx="12.5" cy="16" r="7.5" fill="currentColor" />
      <circle className="mark-accent" cx="21" cy="16" r="7.5" fill="currentColor" opacity="0.32" />
    </svg>
  );
}

/**
 * The brand lockup, everywhere the product names itself: the two-disc mark and METERMARK set in the
 * display face (Anton, uppercase, tracked), exactly as the homepage nav shows it. `size` is the mark in
 * pixels; the word scales with it (26px beside the nav's 28px mark). Colour is inherited, so it takes the
 * ink of whatever it sits on — see .wordmark in globals.css.
 */
export function Wordmark({ size = 28, className }: { size?: number; className?: string }) {
  return (
    <span className={className ? `wordmark ${className}` : "wordmark"} style={{ ["--wm" as string]: `${size}px` }}>
      <Logo size={size} className="brand-mark" />
      <span className="wordmark-word">Metermark</span>
    </span>
  );
}
