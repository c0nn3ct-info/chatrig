// A picture drawn twice, for the light and the dark theme. `asset` names its PNGs in docs/assets for the GitHub copy of
// the page (scripts/export-docs.ts); the site itself shows the webp files. Plain <img> elements: the docs' image component would
// drop the class that picks the theme. Each picture links to its full size, for a diagram too small to read on a
// phone.
export function ThemeImage({ light, dark, alt, full }: { light: string; dark: string; alt: string; full?: { light: string; dark: string }; asset?: string }) {
  return (
    <span className="theme-image">
      {(['light', 'dark'] as const).map((t) => {
        const img = <img src={t === 'light' ? light : dark} alt={alt} loading="lazy" decoding="async" />;
        return full ? (
          <a key={t} className={`only-${t}`} href={full[t]}>
            {img}
          </a>
        ) : (
          <span key={t} className={`only-${t}`}>
            {img}
          </span>
        );
      })}
    </span>
  );
}
