import { isRouteErrorResponse, Links, Meta, Outlet, Scripts, ScrollRestoration, useParams } from 'react-router';
import { RootProvider } from 'fumadocs-ui/provider/react-router';
import { i18nProvider, uiTranslations } from 'fumadocs-ui/i18n';
import { ru } from '@fumadocs/language/ru';
import { lazy } from 'react';
import type { Route } from './+types/root';
import { i18n, langOf } from '#app/lib/i18n.ts';
import './styles/app.css';

const NotFound = lazy(() => import('./routes/not-found'));
// The search index client (Orama) loads after the page, so it stays off the first paint's network.
const SearchDialog = lazy(() => import('#app/components/search-dialog.tsx'));

const translations = i18n.translations().extend(uiTranslations()).add({ en: { displayName: 'English' } }).preset('ru', ru());

export const links: Route.LinksFunction = () => [
  { rel: 'icon', href: '/favicon.svg', type: 'image/svg+xml' },
];

export function Layout({ children }: { children: React.ReactNode }) {
  const lang = langOf(useParams().lang);
  return (
    <html lang={lang} data-accent="graphite" suppressHydrationWarning>
      <head>
        <meta charSet="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <meta name="theme-color" media="(prefers-color-scheme: light)" content="#ffffff" />
        <meta name="theme-color" media="(prefers-color-scheme: dark)" content="#121110" />
        <Meta />
        <Links />
      </head>
      <body>
        <RootProvider i18n={i18nProvider(translations, lang)} search={{ SearchDialog }}>
          {children}
        </RootProvider>
        <ScrollRestoration />
        <Scripts />
      </body>
    </html>
  );
}

export default function App() {
  return <Outlet />;
}

export function ErrorBoundary({ error }: Route.ErrorBoundaryProps) {
  if (isRouteErrorResponse(error) && error.status === 404) return <NotFound />;
  const details = import.meta.env.DEV && error instanceof Error ? error.message : 'Something went wrong.';
  return (
    <main className="error-page">
      <h1>Error</h1>
      <p>{details}</p>
    </main>
  );
}
