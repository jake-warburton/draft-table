/**
 * How a bot picks a card.
 *
 * A bot drafts toward a legal, coherent deck rather than at random. It commits to a hero class the
 * first time it takes a class card, and from then on it keeps to cards that are legal in that deck
 * - its own class, generic cards, and this set's Lightning talent - settling for an off-class card
 * only when the pack offers nothing legal. It fills each armour slot at most once unless a pack
 * forces a duplicate, and it reaches for equipment it can legally wear whenever that slot is empty.
 *
 * The draft engine knows nothing of classes or slots; that meaning lives in the set snapshot. So
 * the policy is built here, over the snapshot, and handed to the engine as a plain choice function
 * of the pack in hand and the bot's own drafted pool.
 *
 * One set-specific assumption: a Lightning card carries a talent but no class, and every hero
 * class in this set carries the Lightning talent (its class cards are themselves Lightning), so
 * Lightning cards are treated as legal in any deck. If a future set pairs Lightning with only
 * some heroes, `legalForDeck` is the one line to revisit.
 */

import type { BotChoiceContext, BotPolicy, DraftCard } from "@draft-table/draft";
import type { OmensSetSnapshot, OmensSnapshotIdentity } from "@draft-table/set-omens/snapshot";

import { OMENS_SET_SNAPSHOT } from "./packs.ts";

type HeroClass = "wizard" | "illusionist" | "runeblade";
type ArmourSlot = "head" | "chest" | "arms" | "legs";

/** The classes a bot commits to. Generic and Lightning are not classes; they narrow no deck. */
const HERO_CLASSES: ReadonlySet<string> = new Set(["wizard", "illusionist", "runeblade"]);
/** The four armour slots a deck fills at most once each. Weapons and off-hands are not limited. */
const ARMOUR_SLOTS: ReadonlySet<string> = new Set(["head", "chest", "arms", "legs"]);

/** Everything the policy needs to know about one card, read once from the snapshot. */
interface CardTraits {
  /** The hero class a bot commits to by taking this card, or null for a generic or talent card. */
  readonly heroClass: HeroClass | null;
  readonly isGeneric: boolean;
  /** A talent card with no class of its own, legal across this Lightning set's decks. */
  readonly isLightning: boolean;
  /** The armour slot this card occupies, or null when it is not armour. */
  readonly slot: ArmourSlot | null;
}

const traitsOf = (identity: OmensSnapshotIdentity): CardTraits => {
  const armour = identity.cardType === "equipment"
    ? identity.types.map((token) => token.toLowerCase()).find((token) => ARMOUR_SLOTS.has(token))
    : undefined;
  return Object.freeze({
    heroClass: HERO_CLASSES.has(identity.cardClass ?? "") ? (identity.cardClass as HeroClass) : null,
    isGeneric: identity.cardClass === "generic",
    isLightning: identity.cardClass === null,
    slot: armour === undefined ? null : (armour as ArmourSlot)
  });
};

/** A card the snapshot does not know is a classless, slotless card the bot is free to take. */
const UNKNOWN_TRAITS: CardTraits = Object.freeze({
  heroClass: null, isGeneric: false, isLightning: false, slot: null
});

export const createDraftBotPolicy = (
  snapshot: Pick<OmensSetSnapshot, "identities"> = OMENS_SET_SNAPSHOT
): BotPolicy => {
  const byId = new Map(snapshot.identities.map((identity) => [identity.id, traitsOf(identity)]));
  const traitsFor = (card: DraftCard): CardTraits => byId.get(card.cardId) ?? UNKNOWN_TRAITS;

  /** The class the bot has committed to: the class of the first class card it drafted, or none. */
  const committedClass = (pool: readonly DraftCard[]): HeroClass | null => {
    for (const card of pool) {
      const heroClass = traitsFor(card).heroClass;
      if (heroClass !== null) return heroClass;
    }
    return null;
  };

  /** Whether a card is legal in the deck the bot is building. Before it commits, everything is. */
  const legalForDeck = (card: CardTraits, committed: HeroClass | null): boolean =>
    card.isGeneric || card.isLightning || committed === null || card.heroClass === committed;

  return (context: BotChoiceContext): string => {
    const committed = committedClass(context.pool);
    const filled = new Set<ArmourSlot>();
    for (const card of context.pool) {
      const slot = traitsFor(card).slot;
      if (slot !== null) filled.add(slot);
    }

    // The one hard rule for every real choice: never a second piece of the same armour slot.
    // Everything below is a preference. If the pack contains only equipment for filled slots,
    // this filter is empty and the engine still requires a pick, so the slot rule yields to the
    // whole-pack fallback exactly as the class rules yield to a forced off-class pick.
    const candidates = context.cards.filter((card) => {
      const slot = traitsFor(card).slot;
      return slot === null || !filled.has(slot);
    });
    const pack = candidates.length > 0 ? candidates : context.cards;

    // Preferences, most wanted first; the first that any card in the pack satisfies wins, and the
    // earliest such card in pack order is taken. Equipment the bot can legally wear for a still
    // empty slot comes first. Once committed, the bot keeps to legal cards - its class, then
    // generic, then talent. Off-class equipment is worse than an off-class spell because it is
    // both unplayable and slot-blocking, so it sits at the very bottom. Before it commits, its hand
    // is free once that equipment is by.
    const wantsLegalEquipment = (card: CardTraits): boolean =>
      card.slot !== null && legalForDeck(card, committed);
    const preferences: readonly ((card: CardTraits) => boolean)[] = committed === null
      ? [wantsLegalEquipment, () => true]
      : [
          wantsLegalEquipment,
          (card) => card.heroClass === committed,
          (card) => card.isGeneric,
          (card) => card.isLightning,
          (card) => card.slot === null,
          () => true
        ];

    for (const prefers of preferences) {
      const choice = pack.find((card) => prefers(traitsFor(card)));
      if (choice !== undefined) return choice.instanceId;
    }
    // Unreachable while the pack holds any card: the last preference accepts anything.
    return pack[0]?.instanceId ?? context.cards[0]?.instanceId ?? "";
  };
};
