import type { Route } from './+types/docs';
import { DocsLayout } from 'fumadocs-ui/layouts/docs';
import { DocsBody, DocsDescription, DocsPage, DocsTitle } from 'fumadocs-ui/layouts/docs/page';
import { Callout } from 'fumadocs-ui/components/callout';
import { useFumadocsLoader } from 'fumadocs-core/source/client';
import { use } from 'react';
import { docs, source } from '#app/lib/source.ts';
import { baseOptions } from '#app/lib/layout.shared.tsx';
import { langOf } from '#app/lib/i18n.ts';
import { SITE } from '#app/lib/site.ts';
import { useMDXComponents } from '#app/components/mdx.tsx';
import '#app/styles/docs.css';

export async function loader({ params }: Route.LoaderArgs) {
  const lang = langOf(params.lang);
  const slugs = params['*'].split('/').filter((v) => v.length > 0);
  const page = source.getPage(slugs, lang);
  if (!page) throw new Response('Not found', { status: 404 });
  // Addresses as Pages serves them, a folder each, so with the trailing slash.
  const at = (url?: string) => (url ? `${SITE}${url}/` : undefined);
  return {
    path: page.path,
    url: at(page.url)!,
    en: at(source.getPage(slugs, 'en')?.url),
    ru: at(source.getPage(slugs, 'ru')?.url),
    // A page not yet written in Russian is shown in English, with a line that says so.
    fallback: lang !== 'en' && !page.path.endsWith(`.${lang}.mdx`),
    pageTree: await source.serializePageTree(source.getPageTree(lang)),
  };
}

type Where = { url: string; en?: string; ru?: string };

function Content({ path, fallback, where }: { path: string; fallback: boolean; where: Where }) {
  const page = docs.getPage(path);
  if (!page) throw new Error(`unknown page: ${path}`);
  const { toc } = use(page.load());
  const Mdx = page.body;
  return (
    <DocsPage toc={toc}>
      <title>{`${page.title} · chatrig`}</title>
      <meta name="description" content={page.description} />
      <link rel="canonical" href={where.url} />
      {where.en && <link rel="alternate" hrefLang="en" href={where.en} />}
      {where.ru && <link rel="alternate" hrefLang="ru" href={where.ru} />}
      {where.en && <link rel="alternate" hrefLang="x-default" href={where.en} />}
      <meta property="og:type" content="article" />
      <meta property="og:url" content={where.url} />
      <meta property="og:title" content={`${page.title} · chatrig`} />
      {page.description && <meta property="og:description" content={page.description} />}
      <meta property="og:image" content={`${SITE}/og.png`} />
      <meta name="twitter:card" content="summary_large_image" />
      <DocsTitle>{page.title}</DocsTitle>
      <DocsDescription>{page.description}</DocsDescription>
      <DocsBody>
        {fallback && <Callout>Эта страница пока есть только на английском.</Callout>}
        <Mdx components={useMDXComponents()} />
      </DocsBody>
    </DocsPage>
  );
}

export default function Page({ loaderData, params }: Route.ComponentProps) {
  const { pageTree } = useFumadocsLoader(loaderData);
  return (
    <DocsLayout {...baseOptions(params.lang)} tree={pageTree}>
      <Content path={loaderData.path} fallback={loaderData.fallback} where={loaderData} />
    </DocsLayout>
  );
}
