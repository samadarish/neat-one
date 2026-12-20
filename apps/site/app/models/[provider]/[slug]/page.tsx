import { permanentRedirect } from 'next/navigation';

// Existing bookmarks, including the old private access links, now open the catalog.
export default function LegacyModelPage() {
  permanentRedirect('/models');
}
