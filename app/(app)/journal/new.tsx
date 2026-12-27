import { useLocalSearchParams } from 'expo-router';

import { RequirePaidRoute } from '../../../auth';
import { EntryEditor } from '../../../components/journal';

/** New journal entry. `?day=YYYY-MM-DD` writes it for an earlier day of the week. */
export default function NewJournalEntry() {
  const { day } = useLocalSearchParams<{ day?: string }>();
  // Somebody here on credits alone can read the journal; new entries belong to the membership.
  return (
    <RequirePaidRoute>
      <EntryEditor day={day} />
    </RequirePaidRoute>
  );
}
