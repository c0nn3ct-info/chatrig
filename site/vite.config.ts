import { reactRouter } from '@react-router/dev/vite';
import tailwindcss from '@tailwindcss/vite';
import { defineConfig } from 'vite';
import { fumadocsMdx } from 'fumadocs-mdx/vite';

export default defineConfig({
  // Alloy declares React 18 as its peer; the site runs React 19 (Fumadocs needs it), so both resolve to one copy.
  resolve: { tsconfigPaths: true, dedupe: ['react', 'react-dom'] },
  // Alloy's modules import their own stylesheets, so the prerender has to bundle them rather than require them.
  ssr: { noExternal: ['@c0nn3ct-info/alloy'] },
  plugins: [fumadocsMdx(), tailwindcss(), reactRouter()],
});
