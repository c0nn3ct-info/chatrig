import { useDocsSearch } from 'fumadocs-core/search/client';
import { staticClient } from 'fumadocs-core/search/client/orama-static';
import { useI18n } from 'fumadocs-ui/contexts/i18n';
import {
  SearchDialog,
  SearchDialogClose,
  SearchDialogContent,
  SearchDialogHeader,
  SearchDialogIcon,
  SearchDialogInput,
  SearchDialogList,
  SearchDialogOverlay,
  type SharedProps,
} from 'fumadocs-ui/components/dialog/search';
// The dialog is drawn with the docs' styles. It loads after the page on every route, so on the landing they arrive
// then, off the first paint.
import '#app/styles/docs.css';

// Search over the index the build wrote to /api/search, in the browser.
export default function StaticSearchDialog(props: SharedProps) {
  const { locale } = useI18n();
  const search = useDocsSearch({ client: staticClient({ from: '/api/search', locale }) });
  return (
    <SearchDialog {...search} {...props}>
      <SearchDialogOverlay />
      <SearchDialogContent>
        <SearchDialogHeader>
          <SearchDialogIcon />
          <SearchDialogInput />
          <SearchDialogClose />
        </SearchDialogHeader>
        <SearchDialogList />
      </SearchDialogContent>
    </SearchDialog>
  );
}
