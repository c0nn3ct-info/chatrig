import { defineI18n } from 'fumadocs-core/i18n';

// English at the root, Russian under /ru. A page not yet written in Russian shows its English text.
export const i18n = defineI18n({
  defaultLanguage: 'en',
  hideLocale: 'default-locale',
  languages: ['en', 'ru'],
});

export type Lang = 'en' | 'ru';
export const langOf = (value?: string): Lang => (value === 'ru' ? 'ru' : 'en');
/** The address of a page in a language: English at the root, Russian under /ru. */
export const localized = (lang: Lang, path: string) => (lang === 'ru' ? `/ru${path === '/' ? '' : path}` : path);
