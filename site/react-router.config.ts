import type { Config } from '@react-router/dev/config';
import fs from 'node:fs/promises';
import type { Info } from './scripts/generate-info';

// A static site for GitHub Pages: every page is prerendered, and nothing runs on a server.
export default {
  ssr: false,
  async prerender({ getStaticPaths }) {
    const info: Info = JSON.parse(await fs.readFile('.react-router/_info', 'utf-8'));
    return [...new Set([...getStaticPaths(), '/', '/ru', '/api/search', ...info.prerender])];
  },
} satisfies Config;
