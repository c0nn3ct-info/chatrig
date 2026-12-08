// A picture drawn twice, for the light and the dark theme. `asset` names its PNGs in docs/assets for the GitHub copy of
// the page (scripts/export-docs.ts); the site itself shows the webp files. Plain <img> elements: the docs' image component would
// drop the class that picks the theme. `narrow` is the same figure laid out top to bottom, shown up to 600 wide so its
// text stays legible on a phone. Each picture links to its full size.
export function ThemeImage({ light, dark, alt, full, narrow }: { light: string; dark: string; alt: string; full?: { light: string; dark: string }; narrow?: { light: string; dark: string }; asset?: string }) {
  return (
    <span className="theme-image">
      {(['light', 'dark'] as const).map((t) => {
        const plain = <img src={t === 'light' ? light : dark} alt={alt} loading="lazy" decoding="async" />;
        const img = narrow ? (
          <picture>
            <source media="(max-width: 600px)" srcSet={narrow[t]} />
            {plain}
          </picture>
        ) : (
          plain
        );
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
