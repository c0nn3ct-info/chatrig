import { createFromSource } from 'fumadocs-core/search/server';
import { source } from '#app/lib/source.ts';

// The index is written once at build time and searched in the browser: the site has no server.
const server = createFromSource(source);

export async function loader() {
  return server.staticGET();
}
