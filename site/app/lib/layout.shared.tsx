import type { BaseLayoutProps } from 'fumadocs-ui/layouts/shared';
import { Lockup } from '#app/components/logo.tsx';
import { langOf, localized } from '#app/lib/i18n.ts';
import { REPO } from '#app/lib/site.ts';

/** The docs' header: the lockup back to the landing page in the reader's language, and the repository. */
export function baseOptions(lang?: string): BaseLayoutProps {
  const l = langOf(lang);
  return {
    nav: {
      title: <Lockup className="docs-lockup" />,
      url: localized(l, '/'),
    },
    githubUrl: REPO,
  };
}
