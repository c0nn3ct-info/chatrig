// Writes the site's docs pages as plain Markdown into the repository's docs/ (English) and docs/ru/ (Russian), so
// GitHub readers get the same text as the site. The site's content/docs is the source; run `npm run export-docs`
// after editing it. The overview page is left out: README.md and README.ru.md play that role on GitHub.
import { readFileSync, writeFileSync, readdirSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const site = join(dirname(fileURLToPath(import.meta.url)), '..');
const source = join(site, 'content/docs');
const repo = join(site, '..');

type Lang = 'en' | 'ru';
const out: Record<Lang, string> = { en: join(repo, 'docs'), ru: join(repo, 'docs/ru') };
const readme: Record<Lang, string> = { en: '../README.md', ru: '../../README.ru.md' };
const header: Record<Lang, string> = {
  en: '<!-- Generated from site/content/docs by `npm run export-docs` in site/. Edit the .mdx source, not this file. -->',
  ru: '<!-- Создано из site/content/docs командой `npm run export-docs` в site/. Правьте исходный .mdx, а не этот файл. -->',
};

function links(body: string, lang: Lang): string {
  const prefix = lang === 'ru' ? '/ru/docs' : '/docs';
  return body.replace(/\]\(([^)\s]+)\)/g, (whole, href: string) => {
    if (!href.startsWith(prefix)) return whole;
    const rest = href.slice(prefix.length);
    const [path, hash] = rest.split('#');
    const page = path.replace(/^\//, '');
    const target = page === '' ? readme[lang] : `./${page}.md`;
    return `](${target}${hash ? `#${hash}` : ''})`;
  });
}

// <Tabs items={[...]}> with <Tab value="X"> children becomes one ### section per tab, with the tab body dedented.
function tabs(body: string): string {
  return body
    .replace(/^<Tabs[^>]*>\n/gm, '')
    .replace(/^<\/Tabs>\n?/gm, '')
    .replace(/^ {2}<Tab value="([^"]+)">\n([\s\S]*?)^ {2}<\/Tab>\n/gm, (_m, name: string, inner: string) => {
      const text = inner.replace(/^ {4}/gm, '').trim();
      return `### ${name}\n\n${text}\n\n`;
    });
}

// <ThemeImage asset="name" ... alt="..." /> becomes a <picture> of docs/assets/name-{light,dark}.png that follows the
// reader's theme on GitHub.
function images(body: string, lang: Lang): string {
  const assets = lang === 'ru' ? '../assets' : './assets';
  return body.replace(/^<ThemeImage\b([^\n]*?)\/>$/gm, (whole, attrs: string) => {
    const asset = /\basset="([^"]+)"/.exec(attrs)?.[1];
    const alt = /\balt="([^"]+)"/.exec(attrs)?.[1];
    if (!asset || !alt) throw new Error(`ThemeImage needs asset and alt: ${whole.slice(0, 80)}`);
    return [
      '<picture>',
      `  <source media="(prefers-color-scheme: dark)" srcset="${assets}/${asset}-dark.png">`,
      `  <img alt="${alt}" src="${assets}/${asset}-light.png">`,
      '</picture>',
    ].join('\n');
  });
}

function convert(file: string, lang: Lang): string {
  const raw = readFileSync(join(source, file), 'utf8');
  const match = /^---\n([\s\S]*?)\n---\n/.exec(raw);
  if (!match) throw new Error(`${file}: no frontmatter`);
  const title = /^title:\s*"?(.*?)"?\s*$/m.exec(match[1])?.[1];
  if (!title) throw new Error(`${file}: no title`);
  let body = raw.slice(match[0].length);
  body = tabs(body);
  body = images(body, lang);
  body = links(body, lang);
  if (/<[A-Z][A-Za-z]*[\s/>]/.test(body.replace(/```[\s\S]*?```/g, ''))) throw new Error(`${file}: unconverted component`);
  return `${header[lang]}\n\n# ${title}\n${body.replace(/\n{3,}/g, '\n\n').replace(/^\n*/, '\n')}`.trimEnd() + '\n';
}

for (const lang of ['en', 'ru'] as const) {
  mkdirSync(out[lang], { recursive: true });
  const files = readdirSync(source).filter((f) =>
    lang === 'ru' ? f.endsWith('.ru.mdx') : f.endsWith('.mdx') && !f.endsWith('.ru.mdx'),
  );
  for (const file of files) {
    const page = file.replace(/(\.ru)?\.mdx$/, '');
    if (page === 'index') continue;
    writeFileSync(join(out[lang], `${page}.md`), convert(file, lang));
  }
  console.log(`${lang}: ${files.length - 1} pages -> ${out[lang]}`);
}
