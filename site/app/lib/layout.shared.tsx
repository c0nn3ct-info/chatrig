import type { ComponentProps } from 'react';
import Link from 'fumadocs-core/link';
import type { BaseLayoutProps } from 'fumadocs-ui/layouts/shared';
import { Lockup } from '#app/components/logo.tsx';
import { langOf, localized } from '#app/lib/i18n.ts';
import { MAKER, REPO } from '#app/lib/site.ts';

/**
 * The docs' title: the lockup back to the landing page, then the maker after a muted ×, a link of its own, as the
 * landing's nav pairs them. Fumadocs gives the title's link props; the pair takes its class, so it keeps the place
 * Fumadocs sets for the title.
 */
function DocsTitle({ className, href, ...props }: ComponentProps<'a'>) {
  return (
    <span className={`${className ?? ''} docs-brand`}>
      <Link href={href} {...props}>
        <Lockup className="docs-lockup" />
      </Link>
      <span className="docs-maker">
        <span aria-hidden="true">×</span>
        <a href={MAKER.href}>{MAKER.name}</a>
      </span>
    </span>
  );
}

/** The docs' header: the lockup back to the landing page in the reader's language, the maker, and the repository. */
export function baseOptions(lang?: string): BaseLayoutProps {
  const l = langOf(lang);
  return {
    nav: {
      title: DocsTitle,
      url: localized(l, '/'),
    },
    githubUrl: REPO,
  };
}
