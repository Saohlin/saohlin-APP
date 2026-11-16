import { useRouter } from 'expo-router';
import { useMemo } from 'react';
import { FlatList, Pressable, View } from 'react-native';

import {
  EmptyState,
  ErrorState,
  Icon,
  LoadingState,
  OfflineState,
  Screen,
  SoftCard,
  Text,
  TopBar,
  useHeaderInset,
} from '../../../components/ui';
import { CardsError } from '../../../features/cards/api';
import { CardArt } from '../../../features/cards/components/CardArt';
import { useCardHistory } from '../../../features/cards/hooks';
import type { CardHistoryItem } from '../../../features/cards/types';
import { useI18n } from '../../../i18n';
import { useTheme } from '../../../theme';

const THUMB = 44;

/** `YYYY-MM-DD` (a Prague day) as the app writes dates: 16. 11. 2026. */
function czechDay(day: string) {
  const [y, m, d] = day.split('-').map(Number);
  return `${d}. ${m}. ${y}`;
}

/**
 * Historie výkladů (Proposal §4.9): every card the user drew, newest first,
 * 30 at a time. A card with a reading opens that conversation; one without
 * opens the card, where the reading can still be asked for. A card that is
 * no longer published keeps its name and date but cannot be opened.
 */
export default function CardHistory() {
  const { t } = useI18n();
  const router = useRouter();
  const headerInset = useHeaderInset();
  const history = useCardHistory();
  const items = useMemo(() => history.data?.pages.flatMap((p) => p.items) ?? [], [history.data]);

  const open = (item: CardHistoryItem) => {
    if (item.conversationId) {
      router.navigate({ pathname: '/chat', params: { c: item.conversationId } });
    } else if (item.cardId && item.artUrl) {
      router.push({ pathname: '/card/[id]', params: { id: item.cardId, draw: item.id } });
    }
  };

  const header = <TopBar title={t('cards.drawHistory')} onBack={() => router.back()} />;

  if (history.isPending || history.error || items.length === 0) {
    const offline = history.error instanceof CardsError && history.error.kind === 'offline';
    return (
      <Screen header={header}>
        {history.isPending ? (
          <LoadingState spinner />
        ) : history.error ? (
          offline ? (
            <OfflineState onRetry={() => void history.refetch()} />
          ) : (
            <ErrorState title={t('cards.historyLoadFailed')} onRetry={() => void history.refetch()} />
          )
        ) : (
          <EmptyState
            icon={null}
            title={t('cards.historyEmptyTitle')}
            message={t('cards.historyEmptyMessage')}
            actionLabel={t('cards.draw')}
            onAction={() => router.navigate('/cards')}
          />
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
        keyExtractor={(item) => item.id}
        showsVerticalScrollIndicator={false}
        onEndReachedThreshold={0.4}
        onEndReached={() => {
          if (history.hasNextPage && !history.isFetchingNextPage) void history.fetchNextPage();
        }}
        renderItem={({ item }) => <HistoryRow item={item} onPress={() => open(item)} />}
      />
    </Screen>
  );
}

function HistoryRow({ item, onPress }: { item: CardHistoryItem; onPress: () => void }) {
  const { t } = useI18n();
  const { colors } = useTheme();
  const read = !!item.conversationId;
  const openable = read || (!!item.cardId && !!item.artUrl);
  const status = read ? t('cards.historyRead') : openable ? t('cards.historyNotRead') : t('cards.historyGone');
  return (
    <Pressable
      accessibilityRole={openable ? 'button' : undefined}
      accessibilityLabel={`${item.cardName}. ${czechDay(item.drawDay)}. ${status}`}
      disabled={!openable}
      onPress={onPress}
      className="active:opacity-85">
      <SoftCard padding="flex-row items-center gap-sm px-md py-sm">
        <CardArt uri={item.artUrl} name={item.cardName} width={THUMB} />
        <View className="flex-1 gap-xxs">
          <Text variant="bodyMedium" numberOfLines={1}>
            {item.cardName}
          </Text>
          <View className="flex-row items-center gap-xxs">
            <Icon name={read ? 'chat' : 'clock'} size={11} color={colors.textTertiary} />
            <Text variant="micro" tone="tertiary">
              {`${czechDay(item.drawDay)} · ${status}`}
            </Text>
          </View>
        </View>
        {openable ? <Icon name="chevron-right" size={15} /> : null}
      </SoftCard>
    </Pressable>
  );
}
