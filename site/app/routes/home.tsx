import { lazy, Suspense } from 'react';
// Before the landing's modules, so its rules come before Alloy's component styles, as when app.css carried them.
import '#app/styles/landing.css';
import type { Route } from './+types/home';
import { Landing } from '#app/landing/landing.tsx';
import { WORDS } from '#app/landing/copy.ts';
import { langOf } from '#app/lib/i18n.ts';
import { SITE } from '#app/lib/site.ts';

// Lazy, so the docs layout it uses stays out of the landing's first load.
const NotFound = lazy(() => import('./not-found'));

/** The optional segment is a language, and the only one with an address of its own is Russian. */
const known = (lang?: string) => lang === undefined || lang === 'ru' || lang === 'index.html';

export function meta({ params }: Route.MetaArgs) {
  if (!known(params.lang)) return [{ title: 'Not found · chatrig' }];
  const lang = langOf(params.lang);
  const m = WORDS[lang].meta;
  // Addresses as Pages serves them: /ru is the folder /ru/.
  const url = lang === 'ru' ? `${SITE}/ru/` : `${SITE}/`;
  return [
    { title: m.title },
    { name: 'description', content: m.description },
    { tagName: 'link', rel: 'canonical', href: url },
    { tagName: 'link', rel: 'alternate', hrefLang: 'en', href: `${SITE}/` },
    { tagName: 'link', rel: 'alternate', hrefLang: 'ru', href: `${SITE}/ru/` },
    { tagName: 'link', rel: 'alternate', hrefLang: 'x-default', href: `${SITE}/` },
    { property: 'og:type', content: 'website' },
    { property: 'og:url', content: url },
    { property: 'og:title', content: m.title },
    { property: 'og:description', content: m.description },
    { property: 'og:image', content: `${SITE}/og.png` },
    { property: 'og:image:width', content: '1280' },
    { property: 'og:image:height', content: '640' },
    { name: 'twitter:card', content: 'summary_large_image' },
  ];
}

export default function Home({ params }: Route.ComponentProps) {
  if (!known(params.lang)) {
    return (
      <Suspense fallback={null}>
        <NotFound />
      </Suspense>
    );
  }
  return <Landing lang={langOf(params.lang)} />;
}
