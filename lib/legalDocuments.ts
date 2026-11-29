/**
 * The four Legal & Privacy pages, shown inside the app (Claudia, email of 20 Nov 2026:
 * "All documents should be displayed directly inside the app, as individual pages.
 * I don't want users to be redirected to an external website.").
 *
 * Text: her drafts of 20 Nov 2026, word for word (files in "legal & privacy asma",
 * Downloads). They are DRAFTS, to be reviewed before the public launch for EU law and
 * the Czech and Slovak markets. Bundled with the app, so the pages open offline and
 * before an account exists (registration and the paywall link here too).
 *
 * Claudia can change them in the admin panel (Texts > legal:...); the app shows
 * her version (lib/legalText.ts) and falls back to these. After changing them
 * here, run supabase/tests/export/texts_catalog.ts so the admin panel has them.
 */

export type LegalDocId = 'terms' | 'privacy' | 'membership' | 'ai';

export type LegalBlock =
  | { kind: 'heading'; text: string }
  | { kind: 'paragraph'; text: string }
  /** An address block: one line each, the first may be bold (a name). */
  | { kind: 'lines'; lines: { text: string; strong?: boolean }[] }
  | { kind: 'bullets'; items: string[] };

export type LegalDocument = { id: LegalDocId; title: string; blocks: LegalBlock[] };

/** Written as plain text in the documents; shown as a tappable address. */
export const LEGAL_EMAIL = 'info@saohlin.com';

const OPERATOR = { text: 'Claudia Šimonová', strong: true };
const ICO = { text: 'IČO: 01093461' };
const SEAT = { text: 'Sídlo: Rájov 37, 381 01 Zlatá Koruna, Česká republika' };
const PHONE = { text: 'Telefon: +39 340 193 2208' };
const EMAIL = { text: `E-mail: ${LEGAL_EMAIL}` };

export const LEGAL_DOCUMENTS: Record<LegalDocId, LegalDocument> = {
  terms: {
    id: 'terms',
    title: 'Obchodní podmínky a podmínky používání',
    blocks: [
      { kind: 'heading', text: '1. Provozovatel' },
      { kind: 'lines', lines: [OPERATOR, ICO, SEAT, PHONE, EMAIL] },

      { kind: 'heading', text: '2. O aplikaci' },
      {
        kind: 'paragraph',
        text: 'SAOHLIN je aplikace zaměřená na osobní a spirituální rozvoj. Nabízí AI průvodkyni CLAUDIA AI, autorské SAOHLIN CARDS, osobní deník, meditace a další funkce.',
      },
      {
        kind: 'paragraph',
        text: 'CLAUDIA AI je umělá inteligence vytvořená na základě učení Claudie Šimonové. Nenahrazuje lékařskou, psychologickou, právní ani finanční odbornou pomoc. Výklady karet slouží k sebepoznání, nikoliv jako zaručené předpovědi budoucnosti.',
      },

      { kind: 'heading', text: '3. Účet a používání' },
      { kind: 'paragraph', text: 'Uživatel odpovídá za zabezpečení svého účtu a zavazuje se používat aplikaci v souladu se zákonem.' },
      {
        kind: 'paragraph',
        text: 'Účet lze odstranit prostřednictvím nastavení aplikace. Nakládání s osobními údaji upravují samostatné Zásady ochrany osobních údajů.',
      },

      { kind: 'heading', text: '4. Předplatné a platby' },
      {
        kind: 'paragraph',
        text: 'SAOHLIN nabízí placené předplatné. Aktuální cena, délka případného zkušebního období a podmínky automatického obnovení se zobrazují před nákupem.',
      },
      {
        kind: 'paragraph',
        text: 'Předplatné lze zrušit prostřednictvím příslušné platební platformy. Samotné odstranění aplikace předplatné neruší.',
      },
      {
        kind: 'paragraph',
        text: 'Práva na odstoupení od smlouvy, reklamaci a případné vrácení peněz se řídí příslušnými spotřebitelskými předpisy a podmínkami nákupu. Zákonná práva spotřebitele nejsou těmito podmínkami omezena.',
      },

      { kind: 'heading', text: '5. Autorská práva' },
      {
        kind: 'paragraph',
        text: 'Název SAOHLIN, originální ilustrace, karty, texty, meditace a další autorský obsah jsou chráněny příslušnými právy duševního vlastnictví.',
      },
      { kind: 'paragraph', text: 'Bez oprávnění není dovoleno tento obsah komerčně kopírovat, distribuovat nebo prodávat.' },

      { kind: 'heading', text: '6. Odpovědnost a dostupnost' },
      { kind: 'paragraph', text: 'Aplikace neposkytuje záruku konkrétních osobních nebo životních výsledků. Odpovědi AI mohou obsahovat nepřesnosti.' },
      {
        kind: 'paragraph',
        text: 'Provozovatel může aplikaci aktualizovat a provádět technickou údržbu. Tím nejsou dotčena zákonná práva uživatelů z vadného plnění.',
      },

      { kind: 'heading', text: '7. Ochrana údajů a kontakt' },
      {
        kind: 'paragraph',
        text: 'Zpracování osobních údajů, včetně konverzací, paměti a deníku, upravují samostatné Zásady ochrany osobních údajů.',
      },
      { kind: 'paragraph', text: `Dotazy, reklamace a stížnosti lze zasílat na ${LEGAL_EMAIL}.` },
      {
        kind: 'paragraph',
        text: 'Právní vztahy se řídí českým právem, aniž by byla omezena povinná spotřebitelská ochrana uživatelů v jiných zemích, zejména na Slovensku.',
      },
    ],
  },

  privacy: {
    id: 'privacy',
    title: 'Zásady ochrany osobních údajů (GDPR)',
    blocks: [
      { kind: 'heading', text: '1. Kdo zpracovává vaše údaje' },
      { kind: 'lines', lines: [OPERATOR, ICO, SEAT, EMAIL, PHONE] },

      { kind: 'heading', text: '2. Jaké údaje zpracováváme' },
      { kind: 'paragraph', text: 'Při používání aplikace SAOHLIN můžeme zpracovávat:' },
      {
        kind: 'bullets',
        items: [
          'Registrační údaje, například e-mail.',
          'Obsah konverzací s CLAUDIA AI.',
          'Zápisy v osobním deníku.',
          'Informace uložené do paměti AI.',
          'Údaje o předplatném a platbách.',
          'Technické údaje potřebné pro provoz a zabezpečení aplikace.',
          'Hlasové vstupy, pokud uživatel využívá hlasové funkce.',
        ],
      },

      { kind: 'heading', text: '3. Proč údaje zpracováváme' },
      {
        kind: 'paragraph',
        text: 'Údaje používáme k poskytování aplikace, personalizaci odpovědí AI, správě uživatelských účtů a předplatného, zabezpečení služby a plnění zákonných povinností.',
      },
      {
        kind: 'paragraph',
        text: 'Právním základem je zejména plnění smlouvy, splnění zákonných povinností a oprávněný zájem na zabezpečení služby. Pokud je pro určité zpracování vyžadován souhlas, požádáme o něj samostatně.',
      },

      { kind: 'heading', text: '4. Kdo má k údajům přístup' },
      {
        kind: 'paragraph',
        text: 'Údaje mohou v nezbytném rozsahu zpracovávat naši smluvní poskytovatelé technických služeb, například provozovatelé cloudového úložiště, AI technologií a platebních systémů.',
      },
      { kind: 'paragraph', text: 'Údaje neprodáváme třetím stranám.' },
      {
        kind: 'paragraph',
        text: 'Pokud dochází k předávání údajů mimo Evropský hospodářský prostor, používáme odpovídající zákonné mechanismy ochrany.',
      },

      { kind: 'heading', text: '5. Jak dlouho údaje uchováváme' },
      {
        kind: 'paragraph',
        text: 'Údaje uchováváme pouze po dobu nezbytnou pro poskytování služby, zabezpečení účtu a splnění zákonných povinností.',
      },
      {
        kind: 'paragraph',
        text: 'Po odstranění účtu osobní údaje vymažeme nebo anonymizujeme, pokud jejich další uchování nevyžaduje zákon nebo jiný platný právní důvod.',
      },

      { kind: 'heading', text: '6. Vaše práva' },
      {
        kind: 'paragraph',
        text: 'Máte právo požádat o přístup ke svým údajům, jejich opravu, výmaz, omezení zpracování nebo přenositelnost, pokud jsou splněny zákonné podmínky. Můžete také vznést námitku proti zpracování založenému na oprávněném zájmu a odvolat případný souhlas.',
      },
      { kind: 'paragraph', text: `Své požadavky zasílejte na ${LEGAL_EMAIL}.` },
      {
        kind: 'paragraph',
        text: 'Máte rovněž právo podat stížnost u Úřadu pro ochranu osobních údajů nebo příslušného dozorového úřadu.',
      },

      { kind: 'heading', text: '7. Zabezpečení' },
      {
        kind: 'paragraph',
        text: 'Používáme přiměřená technická a organizační opatření k ochraně osobních údajů před neoprávněným přístupem, ztrátou a zneužitím.',
      },

      { kind: 'heading', text: '8. Změny zásad' },
      {
        kind: 'paragraph',
        text: 'Tyto zásady můžeme aktualizovat, zejména při změnách funkcí aplikace nebo způsobu zpracování údajů. Aktuální verze bude dostupná v aplikaci SAOHLIN.',
      },
    ],
  },

  membership: {
    id: 'membership',
    title: 'Členství, zrušení předplatného a reklamace',
    blocks: [
      { kind: 'heading', text: '1. Cena členství' },
      { kind: 'paragraph', text: 'Členství SAOHLIN APP stojí 14,99 € měsíčně.' },
      {
        kind: 'paragraph',
        text: 'Předplatné se automaticky obnovuje každý měsíc, dokud ho uživatel nezruší. Cena a podmínky platby jsou uvedeny před nákupem.',
      },

      { kind: 'heading', text: '2. Zrušení členství' },
      {
        kind: 'paragraph',
        text: 'Členství můžete kdykoliv zrušit prostřednictvím správy předplatného v aplikaci nebo na platformě, přes kterou jste ho zakoupili.',
      },
      {
        kind: 'paragraph',
        text: 'Po zrušení vám přístup ke všem zaplaceným funkcím zůstává až do konce aktuálního zaplaceného období. Další platba již nebude účtována, pokud předplatné zrušíte před jeho obnovením.',
      },
      { kind: 'paragraph', text: 'Odinstalování aplikace samo o sobě předplatné neruší.' },

      { kind: 'heading', text: '3. Vrácení peněz a odstoupení od smlouvy' },
      { kind: 'paragraph', text: 'Zrušení členství samo o sobě nezakládá nárok na vrácení platby za již započaté období.' },
      {
        kind: 'paragraph',
        text: 'Tím nejsou dotčena zákonná práva spotřebitele, zejména právo na odstoupení od smlouvy, pokud se uplatní, ani práva při vadném poskytování digitální služby.',
      },
      {
        kind: 'paragraph',
        text: 'Pokud jste předplatné zakoupili přes Apple App Store nebo Google Play, žádosti o vrácení peněz se vyřizují podle příslušného nákupního procesu a zákonných práv spotřebitele.',
      },

      { kind: 'heading', text: '4. Reklamace' },
      { kind: 'paragraph', text: 'Pokud aplikace nefunguje správně nebo máte problém s platbou či členstvím, kontaktujte nás na:' },
      { kind: 'paragraph', text: LEGAL_EMAIL },
      { kind: 'paragraph', text: 'Do zprávy uveďte e-mail spojený s účtem a stručný popis problému.' },
      {
        kind: 'paragraph',
        text: 'Reklamaci vyřídíme v zákonné lhůtě, zpravidla nejpozději do 30 dnů, pokud právní předpisy nestanoví jinak nebo se zákonným způsobem nedohodneme na delší lhůtě.',
      },

      { kind: 'heading', text: '5. Kontakt' },
      { kind: 'lines', lines: [OPERATOR, ICO, EMAIL] },
    ],
  },

  ai: {
    id: 'ai',
    title: 'O CLAUDIA AI',
    blocks: [
      {
        kind: 'paragraph',
        text: 'CLAUDIA AI je inteligentní AI průvodce vytvořený na základě filozofie, znalostí a autorských principů SAOHLIN. Jeho posláním je podporovat osobní a spirituální rozvoj, sebepoznání a vědomé utváření vlastní reality.',
      },
      {
        kind: 'paragraph',
        text: 'Komunikace s CLAUDIA AI má informační, vzdělávací a seberozvojový charakter. Nenahrazuje odborné zdravotní, psychologické, právní ani finanční poradenství.',
      },
      {
        kind: 'paragraph',
        text: 'Odpovědi jsou generovány umělou inteligencí a mohou obsahovat nepřesnosti. Každý uživatel nese plnou odpovědnost za svá rozhodnutí, jednání a způsob využití poskytnutých informací.',
      },
      {
        kind: 'paragraph',
        text: 'Výklady SAOHLIN CARDS slouží jako nástroj sebepoznání, osobní reflexe a inspirace, nikoliv jako zaručená předpověď budoucnosti.',
      },
    ],
  },
};

/** Order in Settings: the same as her email. */
export const LEGAL_ORDER: LegalDocId[] = ['terms', 'privacy', 'membership', 'ai'];

export function isLegalDocId(v: unknown): v is LegalDocId {
  return v === 'terms' || v === 'privacy' || v === 'membership' || v === 'ai';
}
