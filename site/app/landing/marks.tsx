// One component for every brand mark and tool icon on the page: the inline marks of logos.tsx, the drawn data of
// marks.data.ts, and one picture (Happy) that exists only as a bitmap, drawn as a mask so it takes the
// text colour like the rest.
import type { CSSProperties } from 'react';
import { LOGOS, type LogoKey } from '#app/landing/logos.tsx';
import { MARKS, type MarkKey } from '#app/landing/marks.data.ts';

const MASKS = { happy: '/marks/happy.png' } as const;
export type BrandKey = LogoKey | MarkKey | keyof typeof MASKS;

export function BrandMark({ name, className }: { name: BrandKey; className?: string }) {
  if (name in MASKS) {
    const url = `url(${MASKS[name as keyof typeof MASKS]})`;
    return <span className={`brand-mask ${className ?? ''}`} aria-hidden="true" style={{ maskImage: url, WebkitMaskImage: url } as CSSProperties} />;
  }
  if (name in LOGOS) {
    const Logo = LOGOS[name as LogoKey];
    return <Logo className={className} />;
  }
  const m = MARKS[name as MarkKey];
  return (
    <svg className={className} viewBox={m.vb} fill="currentColor" aria-hidden="true" focusable="false" dangerouslySetInnerHTML={{ __html: m.body }} />
  );
}
