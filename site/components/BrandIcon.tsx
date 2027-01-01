import { BRAND_ICONS, type BrandIconKey } from "./brand-icons";

/** Monochrome brand mark, 24×24, painted with currentColor. */
export function BrandIcon({ name, size = 22, className }: { name: BrandIconKey; size?: number; className?: string }) {
  const icon = BRAND_ICONS[name];
  return (
    <svg
      viewBox={icon.viewBox}
      width={size}
      height={size}
      fill="currentColor"
      fillRule="evenodd"
      aria-hidden="true"
      focusable="false"
      className={className}
      dangerouslySetInnerHTML={{ __html: icon.body }}
    />
  );
}
