import { register } from 'fumadocs-mdx/node';
import { mkdir, writeFile } from 'node:fs/promises';

register();

export interface Info {
  prerender: string[];
}

const { source } = await import('../app/lib/source.ts');
const info: Info = {
  prerender: source.getPages().map((page) => page.url),
};

await mkdir('.react-router', { recursive: true });
await writeFile('.react-router/_info', JSON.stringify(info));

// The sitemap: the landing page and every docs page, each with its other language. Addresses end in a slash, as
// Pages serves a prerendered page as a folder.
const SITE = 'https://chatrig.c0nn3ct.info';
const at = (url: string) => `${SITE}${url === '/' ? '' : url}/`;
const pairs: { en: string; ru: string }[] = [{ en: at('/'), ru: at('/ru') }];
for (const page of source.getPages('en')) {
  const ru = source.getPage(page.slugs, 'ru');
  pairs.push({ en: at(page.url), ru: at(ru?.url ?? page.url) });
}
const entry = (loc: string, p: { en: string; ru: string }) =>
  `  <url>\n    <loc>${loc}</loc>\n    <xhtml:link rel="alternate" hreflang="en" href="${p.en}"/>\n    <xhtml:link rel="alternate" hreflang="ru" href="${p.ru}"/>\n    <xhtml:link rel="alternate" hreflang="x-default" href="${p.en}"/>\n  </url>`;
const sitemap = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">
${pairs.flatMap((p) => [entry(p.en, p), entry(p.ru, p)]).join('\n')}
</urlset>
`;
await writeFile('.react-router/sitemap.xml', sitemap);
