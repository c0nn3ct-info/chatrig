import { HomeLayout } from 'fumadocs-ui/layouts/home';
import { Link } from 'react-router';
import { baseOptions } from '#app/lib/layout.shared.tsx';
import '#app/styles/docs.css';

export function meta() {
  return [{ title: 'Not found · chatrig' }];
}

export default function NotFound() {
  return (
    <HomeLayout {...baseOptions()}>
      <main className="not-found">
        <h1 className="al-display-l">This page is not here</h1>
        <p className="al-lead al-muted">The address may be old, or the page moved in the docs.</p>
        <Link to="/docs">Open the docs</Link>
      </main>
    </HomeLayout>
  );
}
