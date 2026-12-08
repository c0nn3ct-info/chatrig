import type { Route } from './+types/docs';
import { DocsLayout } from 'fumadocs-ui/layouts/docs';
import { DocsBody, DocsDescription, DocsPage, DocsTitle } from 'fumadocs-ui/layouts/docs/page';
import { Callout } from 'fumadocs-ui/components/callout';
import { useFumadocsLoader } from 'fumadocs-core/source/client';
import { use } from 'react';
import { docs, source } from '#app/lib/source.ts';
import { baseOptions } from '#app/lib/layout.shared.tsx';
import { langOf } from '#app/lib/i18n.ts';
import { useMDXComponents } from '#app/components/mdx.tsx';

export async function loader({ params }: Route.LoaderArgs) {
  const lang = langOf(params.lang);
  const slugs = params['*'].split('/').filter((v) => v.length > 0);
  const page = source.getPage(slugs, lang);
  if (!page) throw new Response('Not found', { status: 404 });
  return {
    path: page.path,
    // A page not yet written in Russian is shown in English, with a line that says so.
    fallback: lang !== 'en' && !page.path.endsWith(`.${lang}.mdx`),
    pageTree: await source.serializePageTree(source.getPageTree(lang)),
  };
}

function Content({ path, fallback }: { path: string; fallback: boolean }) {
  const page = docs.getPage(path);
  if (!page) throw new Error(`unknown page: ${path}`);
  const { toc } = use(page.load());
  const Mdx = page.body;
  return (
    <DocsPage toc={toc}>
      <title>{`${page.title} · chatrig`}</title>
      <meta name="description" content={page.description} />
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
      <Content path={loaderData.path} fallback={loaderData.fallback} />
    </DocsLayout>
  );
}
