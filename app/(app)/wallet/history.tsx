import { Redirect, useRouter } from 'expo-router';
import { useCallback, useEffect, useState } from 'react';
import { FlatList, View } from 'react-native';

import { useSession } from '../../../auth';
import { EmptyState, ErrorState, LoadingState, Screen, SoftCard, Text, TopBar, useHeaderInset } from '../../../components/ui';
import { useI18n, type Dictionary, type Path } from '../../../i18n';
import { getCreditHistory, HISTORY_PAGE, type CreditEntry } from '../../../lib/api/credits';

const KIND: Record<Exclude<CreditEntry['kind'], 'charge'>, Path<Dictionary>> = {
  welcome: 'credits.kindWelcome',
  purchase: 'credits.kindPurchase',
  refund: 'credits.kindRefund',
  refund_reversed: 'credits.kindRefundReversed',
  correction: 'credits.kindCorrection',
};
const FEATURE: Record<NonNullable<CreditEntry['feature']>, Path<Dictionary>> = {
  reply: 'credits.kindReply',
  voice: 'credits.kindVoice',
  dictation: 'credits.kindDictation',
};

const labelOf = (e: CreditEntry): Path<Dictionary> =>
  e.kind === 'charge' ? FEATURE[e.feature ?? 'reply'] : KIND[e.kind];

function when(iso: string) {
  const d = new Date(iso);
  return `${d.getDate()}. ${d.getMonth() + 1}. ${d.getFullYear()} ${d.getHours()}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/** Every credit added and used, newest first, a page at a time. */
export default function CreditHistory() {
  const { t, formatNumber } = useI18n();
  const router = useRouter();
  const headerInset = useHeaderInset();
  const { credits } = useSession();
  const [items, setItems] = useState<CreditEntry[]>([]);
  const [state, setState] = useState<'loading' | 'more' | 'ready' | 'error'>('loading');
  const [done, setDone] = useState(false);

  const load = useCallback(async (before: number | null) => {
    setState(before === null ? 'loading' : 'more');
    try {
      const page = await getCreditHistory(before);
      setItems((prev) => (before === null ? page : [...prev, ...page]));
      setDone(page.length < HISTORY_PAGE);
      setState('ready');
    } catch {
      // Later pages: what is shown stays, and reaching the end tries again.
      setState(before === null ? 'error' : 'ready');
    }
  }, []);
  useEffect(() => {
    void load(null);
  }, [load]);

  if (!credits.on) return <Redirect href="/profile" />;
  const header = <TopBar title={t('credits.history')} onBack={() => (router.canGoBack() ? router.back() : router.replace('/wallet'))} />;

  if (state === 'loading' || state === 'error' || items.length === 0) {
    return (
      <Screen header={header}>
        {state === 'loading' ? (
          <LoadingState spinner />
        ) : state === 'error' ? (
          <ErrorState title={t('credits.loadFailed')} onRetry={() => void load(null)} />
        ) : (
          <EmptyState icon={null} title={t('credits.historyEmptyTitle')} message={t('credits.historyEmptyMessage')} />
        )}
      </Screen>
    );
  }

  return (
    <Screen padded={false} headerInset={false} header={header}>
      <FlatList
        className="flex-1"
        contentContainerClassName="px-gutter pb-xl gap-xs"
        contentContainerStyle={{ paddingTop: headerInset }}
        data={items}
        keyExtractor={(e) => String(e.id)}
        showsVerticalScrollIndicator={false}
        onEndReachedThreshold={0.4}
        onEndReached={() => {
          if (!done && state === 'ready') void load(items[items.length - 1].id);
        }}
        renderItem={({ item }) => {
          const amount = `${item.amount > 0 ? '+' : '-'}${formatNumber(Math.abs(item.amount))}`;
          return (
            <SoftCard
              padding="flex-row items-center gap-sm px-md py-sm"
              accessible
              accessibilityLabel={`${t(labelOf(item))}, ${amount}, ${when(item.createdAt)}`}>
              <View className="flex-1 gap-xxs">
                <Text variant="chat">{t(labelOf(item))}</Text>
                <Text variant="micro" tone="tertiary">
                  {when(item.createdAt)}
                </Text>
              </View>
              <Text variant="bodyMedium" tone={item.amount > 0 ? 'accent' : 'secondary'}>
                {amount}
              </Text>
            </SoftCard>
          );
        }}
      />
    </Screen>
  );
}
