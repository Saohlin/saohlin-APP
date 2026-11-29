/**
 * "Export my data" (GDPR Art. 15 and 20; Proposal §4: one button). The server
 * collects and decrypts everything SAOHLIN keeps about the signed-in user
 * (public.export_my_data); here it is saved as a JSON file and handed to the
 * system share sheet, where the user can save it to Files, mail it, and so on.
 *
 * expo-sharing is loaded behind a guard, like the other native modules added
 * after the first builds; without it iOS still shares the file through React
 * Native's own share sheet.
 */
import { File, Paths } from 'expo-file-system';
import { Platform, Share } from 'react-native';

import { supabase } from './supabase';

type SharingModule = typeof import('expo-sharing');

function loadSharing(): SharingModule | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    return require('expo-sharing') as SharingModule;
  } catch {
    return null;
  }
}
const sharing = loadSharing();

export type ExportOutcome = 'shared' | 'rateLimited' | 'failed';

export async function exportMyData(dialogTitle: string): Promise<ExportOutcome> {
  const { data, error } = await supabase.rpc('export_my_data');
  if (error) return error.code === '54000' ? 'rateLimited' : 'failed';
  try {
    const day = new Date().toISOString().slice(0, 10);
    const file = new File(Paths.cache, `saohlin-data-${day}.json`);
    file.write(JSON.stringify(data, null, 2));
    if (sharing && (await sharing.isAvailableAsync())) {
      await sharing.shareAsync(file.uri, { mimeType: 'application/json', UTI: 'public.json', dialogTitle });
    } else if (Platform.OS === 'ios') {
      await Share.share({ url: file.uri, title: dialogTitle });
    } else {
      return 'failed';
    }
    return 'shared';
  } catch {
    return 'failed';
  }
}
