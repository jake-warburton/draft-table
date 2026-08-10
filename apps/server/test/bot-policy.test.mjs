import assert from "node:assert/strict";
import test from "node:test";

import { createDraftBotPolicy } from "../src/bot-policy.ts";

/**
 * A tiny made-up set: enough identities to exercise every branch without the real snapshot. Only
 * the fields the policy reads are set - id, cardType, cardClass, and the raw type tokens that
 * carry an armour slot. `cardClass: null` is a Lightning talent card.
 */
const IDENTITIES = [
  { id: "WIZ_A", cardType: "action", cardClass: "wizard", types: ["Wizard", "Action"] },
  { id: "WIZ_B", cardType: "action", cardClass: "wizard", types: ["Wizard", "Action"] },
  { id: "WIZ_ARMS", cardType: "equipment", cardClass: "wizard", types: ["Wizard", "Equipment", "Arms"] },
  { id: "RUNE_A", cardType: "action", cardClass: "runeblade", types: ["Runeblade", "Action"] },
  { id: "RUNE_HEAD", cardType: "equipment", cardClass: "runeblade", types: ["Runeblade", "Equipment", "Head"] },
  { id: "ILL_A", cardType: "action", cardClass: "illusionist", types: ["Illusionist", "Action"] },
  { id: "GEN_A", cardType: "action", cardClass: "generic", types: ["Generic", "Action"] },
  { id: "GEN_HEAD", cardType: "equipment", cardClass: "generic", types: ["Generic", "Equipment", "Head"] },
  { id: "LIGHT_A", cardType: "action", cardClass: null, types: ["Lightning", "Action"] },
  { id: "LIGHT_HEAD", cardType: "equipment", cardClass: null, types: ["Lightning", "Equipment", "Head"] }
];

const policy = createDraftBotPolicy({ identities: IDENTITIES });

let instanceCounter = 0;
/** A drafted card: a fresh instance of a snapshot identity. */
const card = (cardId) => ({ instanceId: `${cardId}#${(instanceCounter += 1)}`, cardId });

/** Runs the policy over a pack and pool and returns the chosen card's id (not its instance). */
const pick = (packIds, poolIds = []) => {
  const cards = packIds.map(card);
  const chosen = policy({
    round: 1, pick: 1, passDirection: "left", seatId: "seat-0", packId: "pack",
    cards, pool: poolIds.map(card)
  });
  return cards.find((entry) => entry.instanceId === chosen).cardId;
};

test("an uncommitted bot with no equipment takes the first card it is offered", () => {
  assert.equal(pick(["WIZ_A", "GEN_A", "RUNE_A"]), "WIZ_A", "its hand is free before it commits");
});

test("an uncommitted bot favours a legal piece of equipment for an empty slot", () => {
  assert.equal(pick(["WIZ_A", "GEN_HEAD"]), "GEN_HEAD", "equipment it can wear comes before a plain card");
  assert.equal(pick(["GEN_A", "WIZ_ARMS"]), "WIZ_ARMS",
    "class equipment is legal before it commits, and taking it is how it commits");
});

test("a committed bot keeps to its own class, then generic, then talent, then anything", () => {
  assert.equal(pick(["GEN_A", "WIZ_B", "LIGHT_A"], ["WIZ_A"]), "WIZ_B", "its own class first");
  assert.equal(pick(["LIGHT_A", "GEN_A", "RUNE_A"], ["WIZ_A"]), "GEN_A", "generic when its class is absent");
  assert.equal(pick(["RUNE_A", "LIGHT_A", "ILL_A"], ["WIZ_A"]), "LIGHT_A", "talent before an off-class card");
  assert.equal(pick(["RUNE_A", "ILL_A"], ["WIZ_A"]), "RUNE_A",
    "only an off-class card is left, so it is forced to take one");
});

test("a committed bot favours equipment it can legally wear over a plain class card", () => {
  assert.equal(pick(["WIZ_B", "WIZ_ARMS"], ["WIZ_A"]), "WIZ_ARMS", "an empty legal slot is worth filling first");
});

test("a committed bot leaves off-class equipment as its absolute last resort", () => {
  assert.equal(pick(["RUNE_HEAD", "GEN_A"], ["WIZ_A"]), "GEN_A",
    "a runeblade head is illegal in a wizard deck, so it is not favoured");
  assert.equal(pick(["RUNE_HEAD", "ILL_A"], ["WIZ_A"]), "ILL_A",
    "an off-class action cannot poison an armour slot, so it comes before off-class equipment");
  assert.equal(pick(["RUNE_HEAD"], ["WIZ_A"]), "RUNE_HEAD",
    "a pack containing only off-class equipment still requires a forced pick");
});

test("a bot refuses a duplicate armour slot unless the pack forces it", () => {
  assert.equal(pick(["GEN_HEAD", "WIZ_B"], ["WIZ_A", "GEN_HEAD"]), "WIZ_B",
    "the head slot is already filled, so a second head is passed over for a legal card");
  assert.equal(pick(["RUNE_HEAD", "WIZ_ARMS"], ["WIZ_A", "GEN_HEAD"]), "WIZ_ARMS",
    "the arms slot is still open, so it takes the legal arms rather than a second head");
  assert.equal(pick(["RUNE_HEAD"], ["WIZ_A", "GEN_HEAD"]), "RUNE_HEAD",
    "a pack containing only a filled-slot piece still requires a forced pick");
});

test("filling a slot with an off-class talent head is legal, and blocks a later head", () => {
  // Lightning is legal in any deck, so a committed wizard may wear a Lightning head...
  assert.equal(pick(["LIGHT_HEAD", "WIZ_B"], ["WIZ_A"]), "LIGHT_HEAD", "a talent head is legal to favour");
  // ...and once worn, another head - even its own class - is refused for a plain card.
  assert.equal(pick(["WIZ_ARMS", "GEN_HEAD"], ["WIZ_A", "LIGHT_HEAD"]), "WIZ_ARMS",
    "the head slot is spent, so the open arms slot is preferred over a second head");
});

test("an unknown card is a takeable, classless, slotless card", () => {
  assert.equal(pick(["MYSTERY", "GEN_A"], ["WIZ_A"]), "GEN_A",
    "a committed bot prefers a known legal card over an unclassifiable one");
  assert.equal(pick(["MYSTERY"], ["WIZ_A"]), "MYSTERY", "but it will take the unknown card when it is all there is");
});
