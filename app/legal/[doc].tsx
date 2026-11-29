import { useLocalSearchParams, useRouter } from 'expo-router';
import { useMemo } from 'react';
import { Linking, View } from 'react-native';

import { Screen, Text, Title, TopBar } from '../../components/ui';
import { LEGAL_DOCUMENTS, LEGAL_EMAIL, isLegalDocId, type LegalBlock } from '../../lib/legalDocuments';
import { legalFromText } from '../../lib/legalText';
import { useTextOverrides } from '../../lib/texts';

/**
 * One Legal & Privacy page: Terms, Privacy (GDPR), Membership & refunds, About
 * CLAUDIA AI. Her texts (lib/legalDocuments.ts), shown inside the app in its own
 * type and colours. Public route: reachable before registration and purchase.
 */
export default function LegalDoc() {
  const router = useRouter();
  const { doc } = useLocalSearchParams<{ doc: string }>();
  const id = isLegalDocId(doc) ? doc : 'terms';
  // Claudia can change a document in the admin panel (Texts); the shipped one is the fallback.
  const edited = useTextOverrides().cs[`legal:${id}`];
  const page = useMemo(() => (edited && legalFromText(id, edited)) || LEGAL_DOCUMENTS[id], [edited, id]);
  const back = () => (router.canGoBack() ? router.back() : router.replace('/'));

  return (
    <Screen scroll header={<TopBar onBack={back} />}>
      <Title center className="pt-sm">
        {page.title}
      </Title>
      <View className="gap-sm pb-xl pt-lg">
        {page.blocks.map((b, i) => (
          <Block key={i} block={b} first={i === 0} />
        ))}
      </View>
    </Screen>
  );
}

const mail = () => void Linking.openURL(`mailto:${LEGAL_EMAIL}`).catch(() => {});

/** A run of text with the contact address tappable (it opens Mail, not a website). */
function WithEmail({ text }: { text: string }) {
  const parts = text.split(LEGAL_EMAIL);
  if (parts.length === 1) return <>{text}</>;
  return (
    <>
      {parts.map((part, i) => (
        <Text key={i} variant="body" tone="secondary">
          {part}
          {i < parts.length - 1 ? (
            <Text variant="body" tone="accent" className="underline" accessibilityRole="link" onPress={mail}>
              {LEGAL_EMAIL}
            </Text>
          ) : null}
        </Text>
      ))}
    </>
  );
}

function Block({ block, first }: { block: LegalBlock; first: boolean }) {
  switch (block.kind) {
    case 'heading':
      return (
        <Text variant="section" accessibilityRole="header" className={first ? '' : 'pt-md'}>
          {block.text}
        </Text>
      );
    case 'paragraph':
      return (
        <Text variant="body" tone="secondary">
          <WithEmail text={block.text} />
        </Text>
      );
    case 'lines':
      return (
        <View>
          {block.lines.map((l, i) => (
            <Text key={i} variant={l.strong ? 'bodyMedium' : 'body'} tone={l.strong ? 'default' : 'secondary'}>
              <WithEmail text={l.text} />
            </Text>
          ))}
        </View>
      );
    case 'bullets':
      return (
        <View className="gap-xxs">
          {block.items.map((item, i) => (
            <View key={i} className="flex-row gap-xs">
              <Text variant="body" tone="secondary">
                •
              </Text>
              <Text variant="body" tone="secondary" className="flex-1">
                {item}
              </Text>
            </View>
          ))}
        </View>
      );
  }
}
