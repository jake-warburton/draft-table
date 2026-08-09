import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const app = new URL("../", import.meta.url);
const file = (name) => fileURLToPath(new URL(name, app));
const IMAGE_ORIGIN = "https://legendstory-production-s3-public.s3.amazonaws.com";
const FABRARY_ORIGIN = "https://fabrary.net";

const build = () => execFileSync("node", ["scripts/build-static.mjs"], { cwd: file(""), stdio: "pipe" });
const builtHtml = () => readFileSync(file("dist/index.html"), "utf8");

const bundleOf = (html) => {
  const match = /<script type="module">([\s\S]*?)<\/script>/.exec(html);
  assert.ok(match !== null, "the built page must inline exactly one module script");
  return match[1];
};

const cleanDist = () => rmSync(file("dist"), { recursive: true, force: true });

/** Every card in the pool, flattened out of whatever grouping is currently rendered. */
const pooledCards = (pool) => pool.children.flatMap((group) =>
  group.children.filter((child) => child.tag === "ol").flatMap((list) => list.children));

/** A minimal node whose `textContent` follows the real rule: writing it replaces every child. */
class Element {
  constructor(tag) {
    this.tag = tag;
    this.children = [];
    this.attributes = {};
    this.text = "";
    this.disabled = false;
    this.focused = false;
    this.hidden = false;
    this.value = "";
    this.selected = false;
    // The CSSOM surface the floating preview positions itself through.
    this.style = {};
  }
  select() { this.selected = true; }
  get textContent() { return this.text + this.children.map((child) => child.textContent).join(""); }
  set textContent(value) { this.children = []; this.text = value; }
  append(...children) { this.children.push(...children); }
  replaceChildren(...children) { this.text = ""; this.children = children; }
  setAttribute(name, value) { this.attributes[name] = String(value); }
  getAttribute(name) { return this.attributes[name] ?? null; }
  focus() {
    this.focused = true;
    if (globalThis.document !== undefined) globalThis.document.activeElement = this;
  }
  get firstChild() { return this.children[0]; }
}

/**
 * Builds, then evaluates this repository's own freshly built artifact against a minimal stub of
 * only the DOM surface it uses. The input is the build output produced in this call, never
 * external text. The stub stays installed for the whole test because the client keeps handling
 * activations after its first render.
 */
const openBuiltClient = (t, options = {}) => {
  const ids = ["pack", "status", "pool", "pool-grouping", "pool-count", "round", "pick", "restart",
    "pack-title", "drafting-heading", "review-heading", "review-pack", "continue",
    "export", "export-link", "export-list", "export-copy", "export-status",
    "rooms", "room-status", "room-forms", "create-form", "create-name", "create-timers",
    "create-pool-hidden", "create-spectators", "create-room", "join-form", "join-code", "join-name",
    "join-password", "join-room", "room-lobby", "room-code", "room-password", "room-share", "lobby-seats", "lobby-spectators",
    "lobby-bots", "lobby-randomize", "lobby-start", "room-leave", "room-deadline", "deadline-label", "deadline-bar",
    "deadline-seconds", "solo-table", "pack-section", "pool-section", "room-controls", "play-again",
    "room-story", "room-feed", "card-preview", "room-export"];
  const nodes = Object.fromEntries(ids.map((id) => [id, new Element("div")]));
  const previousDocument = globalThis.document;
  const previousNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const previousLocalStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const previousDate = globalThis.Date;
  const clipboard = { written: [], reject: false };
  globalThis.document = {
    querySelector: (selector) => nodes[selector.slice(1)] ?? null,
    createElement: (tag) => new Element(tag)
  };
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: {
      clipboard: {
        writeText: (text) => clipboard.reject
          ? Promise.reject(new Error("refused"))
          : (clipboard.written.push(text), Promise.resolve())
      }
    }
  });
  if (options.storage !== undefined) {
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem: (key) => options.storage.get(key) ?? null,
        setItem: (key, value) => { options.storage.set(key, value); }
      }
    });
  }
  if (options.now !== undefined) {
    globalThis.Date = class extends previousDate {
      constructor(...args) {
        if (args.length === 0) super(options.now());
        else super(...args);
      }
      static now() { return options.now(); }
    };
  }
  t.after(() => {
    if (previousDocument === undefined) delete globalThis.document;
    else globalThis.document = previousDocument;
    if (previousNavigator === undefined) delete globalThis.navigator;
    else Object.defineProperty(globalThis, "navigator", previousNavigator);
    if (options.storage !== undefined) {
      if (previousLocalStorage === undefined) delete globalThis.localStorage;
      else Object.defineProperty(globalThis, "localStorage", previousLocalStorage);
    }
    globalThis.Date = previousDate;
    cleanDist();
  });
  nodes.clipboard = clipboard;
  // The page reads its own address once, at load, so a faked location must exist before the
  // bundle runs - not after, the way the room world installs its other fakes.
  const previousLocation = Object.getOwnPropertyDescriptor(globalThis, "location");
  Object.defineProperty(globalThis, "location", {
    configurable: true,
    value: { protocol: "https:", host: "draft.test", search: "", ...options.location }
  });
  t.after(() => {
    if (previousLocation === undefined) delete globalThis.location;
    else Object.defineProperty(globalThis, "location", previousLocation);
  });
  build();
  new Function(bundleOf(builtHtml()))();
  return nodes;
};

test("the build inlines one self-contained module script and copies the stylesheet", (t) => {
  t.after(cleanDist);
  build();

  const html = builtHtml();
  assert.equal(readFileSync(file("dist/styles.css"), "utf8"), readFileSync(file("styles.css"), "utf8"));
  assert.deepEqual(readdirSync(file("dist")).sort(), ["index.html", "styles.css"]);

  const bundle = bundleOf(html);
  assert.doesNotMatch(bundle, /^\s*(?:import|export)\s/m, "no unresolved module syntax may survive");
  assert.doesNotMatch(bundle, /<\/script>/i, "the inline script must not be closable from its own text");
  // Networking exists now, but only the reviewed kind: no XHR, and no origin beyond the two
  // known ones - the room's fetch and socket speak exclusively to the page's own host.
  assert.doesNotMatch(bundle, /XMLHttpRequest/, "no legacy transport sneaks in");
  const origins = new Set([...bundle.matchAll(/https?:\/\/[^/"']+/gu)].map((match) => match[0]));
  assert.deepEqual([...origins].sort(), [FABRARY_ORIGIN, IMAGE_ORIGIN].sort(),
    "card art and the Fabrary hand-off are the only origins in the bundle");
});

test("the build is byte-for-byte deterministic and clears stale output", (t) => {
  t.after(cleanDist);
  build();
  const first = builtHtml();
  writeFileSync(file("dist/stale.js"), "stale");
  build();

  assert.equal(builtHtml(), first);
  assert.equal(existsSync(file("dist/stale.js")), false, "stale output must be removed before emitting");
});

test("the bundle carries every workspace module the client actually imports", (t) => {
  t.after(cleanDist);
  build();
  const bundle = bundleOf(builtHtml());

  for (const id of ["apps/web/src/main.ts", "apps/web/src/table.ts", "apps/web/src/cards.ts", "apps/web/src/pool.ts", "apps/web/src/fabrary.ts",
    "packages/draft/src/index.ts", "packages/engine/src/unbiased-uint32-ticket.ts",
    "packages/set-omens/src/set-snapshot.ts", "packages/set-omens/src/set-snapshot.generated.ts"]) {
    assert.ok(bundle.includes(`modules["${id}"]`), `${id} must be bundled`);
  }
});

test("separate workspace modules keep separate scopes despite colliding private names", (t) => {
  const draft = readFileSync(file("../../packages/draft/src/index.ts"), "utf8");
  const engine = readFileSync(file("../../packages/engine/src/unbiased-uint32-ticket.ts"), "utf8");
  assert.match(draft, /function fail\(/, "the collision this build must survive still exists");
  assert.match(engine, /const fail = /, "the collision this build must survive still exists");

  const nodes = openBuiltClient(t);
  assert.equal(nodes.pack.children.length, 14, "a flattened single scope would have thrown before rendering");
});

test("the built client renders a real opening pack, pool, and live status", (t) => {
  const nodes = openBuiltClient(t);

  assert.equal(nodes.round.textContent, "1");
  assert.equal(nodes.pick.textContent, "1");
  assert.equal(nodes.pack.children.length, 14);
  assert.equal(pooledCards(nodes.pool).length, 0);
  assert.equal(nodes["pool-count"].textContent, "0");
  assert.match(nodes.status.textContent, /Choose one of 14 cards/);
  assert.ok(nodes.pack.children.every((card) => / · (Common|Rare|Majestic)/.test(card.textContent)));
  assert.match(nodes.pack.children[13].textContent, / · Rainbow Foil$/);
});

test("every dealt card shows its own official art and stays readable without it", (t) => {
  const nodes = openBuiltClient(t);

  for (const card of nodes.pack.children) {
    const art = card.children.find((child) => child.tag === "img");
    assert.ok(art !== undefined, "each card carries its own image");
    assert.match(art.attributes.src, new RegExp(`^${IMAGE_ORIGIN}/media/cards/normal/OMN\\d+\\.webp$`));
    assert.equal(art.attributes.alt, "", "the visible card name is already the accessible name");
    assert.equal(art.attributes.loading, "lazy");
    assert.equal(art.attributes.referrerpolicy, "no-referrer");
    assert.ok(Number(art.attributes.width) > 0 && Number(art.attributes.height) > 0, "art reserves its own space");
  }

  const [first] = nodes.pack.children;
  const failed = first.children.find((child) => child.tag === "img");
  const label = first.textContent;
  failed.onerror();
  assert.equal(failed.hidden, true, "a failed image gets out of the way");
  assert.equal(first.textContent, label, "the card keeps its name when its art cannot load");
});

test("the same card identity is requested from exactly one URL", (t) => {
  const nodes = openBuiltClient(t);
  const sources = new Map();
  for (const card of nodes.pack.children) {
    const art = card.children.find((child) => child.tag === "img");
    const id = /\/(OMN\d+)\.webp$/.exec(art.attributes.src)[1];
    const seen = sources.get(id);
    if (seen !== undefined) assert.equal(seen, art.attributes.src, `${id} must resolve to one cacheable URL`);
    sources.set(id, art.attributes.src);
  }
  assert.ok(sources.size > 0);
});

test("clicking a card in the built client drafts it face down and passes a fresh pack", (t) => {
  const nodes = openBuiltClient(t);
  const chosen = nodes.pack.children[2];
  chosen.onclick();

  assert.equal(pooledCards(nodes.pool).length, 0, "the pile stays face down while picking");
  const [deck] = nodes.pool.children;
  assert.equal(deck.className, "deck", "the face-down pool is a deck of backs");
  assert.equal(deck.children.filter((child) => child.className === "deck-card").length, 1,
    "one back per drafted card, and no card data anywhere in it");
  assert.equal(deck.attributes["aria-label"], "1 card drafted, face down");
  assert.equal(nodes["pool-grouping"].hidden, true);
  assert.equal(nodes["pool-grouping"].children.length, 0);
  assert.equal(nodes["pool-count"].textContent, "1", "the count is no secret");
  assert.equal(nodes.pick.textContent, "2");
  assert.equal(nodes.pack.children.length, 13);
});

test("a stale card activation from a superseded pack cannot draft twice", (t) => {
  const nodes = openBuiltClient(t);
  const stale = nodes.pack.children[0];
  stale.onclick();
  stale.onclick();

  assert.equal(nodes["pool-count"].textContent, "1");
});

test("a finished pack pauses the table for review before the next one is dealt", (t) => {
  const nodes = openBuiltClient(t);
  const chosen = nodes.pack.children[0];
  draftCards(nodes, 14);

  assert.equal(nodes.pack.children.length, 0, "the next pack waits behind the review");
  assert.equal(nodes["drafting-heading"].hidden, true);
  assert.equal(nodes["review-heading"].hidden, false);
  assert.equal(nodes["review-pack"].textContent, "1");
  assert.equal(nodes.continue.hidden, false);
  assert.equal(nodes.continue.focused, true, "keyboard flow lands on the one primary action");
  assert.equal(nodes.continue.textContent, "Continue to pack 2");
  assert.equal(nodes.status.textContent, "Pack 1 drafted. Review your pool. Pack 2 passes to the right.");
  assert.equal(nodes["pool-count"].textContent, "14", "fourteen picks - the forced last card is a real pick too");
  assert.equal(pooledCards(nodes.pool).length, 14, "the pile turns face up for the review");
  assert.ok(pooledCards(nodes.pool).some((item) => item.textContent === chosen.textContent),
    "the first card taken is in the face-up pile");
  assert.equal(nodes["pool-grouping"].hidden, false);
  assert.equal(nodes.export.hidden, true, "a part-drafted pool is not a finished one");
});

test("continuing deals the next pack and turns the pile face down again", (t) => {
  const nodes = openBuiltClient(t);
  draftCards(nodes, 14);
  nodes.continue.onclick();

  assert.equal(nodes["review-heading"].hidden, true);
  assert.equal(nodes["drafting-heading"].hidden, false);
  assert.equal(nodes.round.textContent, "2");
  assert.equal(nodes.pick.textContent, "1");
  assert.equal(nodes.pack.children.length, 14);
  assert.equal(nodes.pack.firstChild.focused, true);
  assert.equal(nodes.continue.hidden, true);
  assert.equal(pooledCards(nodes.pool).length, 0);
  assert.equal(nodes.pool.children[0].className, "deck");
  assert.equal(nodes.pool.children[0].children
    .filter((child) => child.className === "deck-card").length, 14,
    "a full pack of backs after the first round");
});

test("the second review names pack two and the last pack ends without one", (t) => {
  const nodes = openBuiltClient(t);
  draftCards(nodes, 28);

  assert.equal(nodes["review-pack"].textContent, "2");
  assert.equal(nodes.continue.textContent, "Continue to pack 3");
  assert.equal(nodes.status.textContent, "Pack 2 drafted. Review your pool. Pack 3 passes to the left.");

  draftCards(nodes, 14);
  assert.equal(nodes.continue.hidden, true, "the finished draft reviews itself; there is no pack 4");
  assert.equal(nodes["review-heading"].hidden, true);
});

test("restarting during a review clears it and deals a fresh face-down draft", (t) => {
  const nodes = openBuiltClient(t);
  draftCards(nodes, 14);
  nodes.restart.onclick();

  assert.equal(nodes.continue.hidden, true);
  assert.equal(nodes["review-heading"].hidden, true);
  assert.equal(nodes.round.textContent, "1");
  assert.equal(nodes.pick.textContent, "1");
  assert.equal(nodes.pack.children.length, 14);
  assert.equal(pooledCards(nodes.pool).length, 0);
  assert.equal(nodes.pool.children[0].className, "deck",
    "a fresh deal starts the deck over, face down");
  assert.equal(nodes.pool.children[0].children
    .filter((child) => child.className === "deck-card").length, 0, "and empty");
});

test("the built client can play a whole three-round draft to forty-two cards", (t) => {
  const nodes = openBuiltClient(t);

  draftCards(nodes, 42);
  assert.equal(pooledCards(nodes.pool).length, 42, "the finished pile is face up");
  assert.equal(nodes.pack.children.length, 0);
  assert.match(nodes.status.textContent, /Draft complete\. You drafted 42 cards\./);
  assert.equal(nodes.status.focused, true);
});

test("restarting deals a new draft from an empty pool", (t) => {
  const nodes = openBuiltClient(t);
  nodes.pack.firstChild.onclick();
  nodes.restart.onclick();

  assert.equal(pooledCards(nodes.pool).length, 0);
  assert.equal(nodes.pick.textContent, "1");
  assert.equal(nodes.pack.children.length, 14);
});

/** Drafts `count` cards by always taking the first card offered, continuing through reviews. */
const draftCards = (nodes, count) => {
  for (let taken = 0; taken < count; taken += 1) {
    if (nodes.continue.hidden === false) nodes.continue.onclick();
    nodes.pack.firstChild.onclick();
  }
};

test("hovering a covered pool card lifts the whole card into a preview by the cursor", (t) => {
  const nodes = openBuiltClient(t);
  nodes.restart.onclick();
  draftCards(nodes, 14);

  const preview = nodes["card-preview"];
  // The shell ships the preview with the hidden attribute; the stub starts everything visible.
  preview.hidden = true;
  const [card] = pooledCards(nodes.pool);
  const art = card.children.find((child) => child.tag === "img");

  card.onmouseenter({ clientX: 100, clientY: 60 });
  assert.equal(preview.hidden, false, "the preview appears with the pointer");
  const shown = preview.children.find((child) => child.tag === "img");
  assert.equal(shown.attributes.src, art.attributes.src, "the preview shows this exact card's own art");
  assert.equal(preview.style.left, "116px", "beside the cursor");
  assert.equal(preview.style.top, "76px", "and just below it");

  card.onmousemove({ clientX: 300, clientY: 200 });
  assert.equal(preview.style.left, "316px", "the preview follows the pointer");
  assert.equal(preview.children.find((child) => child.tag === "img"), shown,
    "following the pointer repositions; it does not rebuild the card");

  card.onmouseleave();
  assert.equal(preview.hidden, true, "the preview leaves with the pointer");
  assert.equal(preview.children.length, 0, "and takes the borrowed art with it");

  card.onfocus();
  assert.equal(preview.hidden, false, "keyboard focus earns the same preview");
  card.onblur();
  assert.equal(preview.hidden, true);
});

const pressed = (nodes) => nodes["pool-grouping"].children
  .filter((control) => control.attributes["aria-pressed"] === "true")
  .map((control) => control.textContent);

test("the pool offers every grouping and starts ungrouped in collector order", (t) => {
  const nodes = openBuiltClient(t);
  draftCards(nodes, 14);

  assert.deepEqual(
    nodes["pool-grouping"].children.map((control) => control.textContent),
    ["Set number", "Class", "Colour", "Type"]
  );
  assert.deepEqual(pressed(nodes), ["Set number"], "exactly one grouping is active at a time");
  assert.equal(nodes.pool.children.length, 5, "set number spreads the run across five side-by-side piles");
  assert.deepEqual(
    nodes.pool.children.map((group) => group.children.filter((child) => child.tag === "ol")[0].children.length),
    [3, 3, 3, 3, 2], "fourteen cards deal into the piles as evenly as five allow");
  assert.ok(nodes.pool.children.every((group) => group.children.every((child) => child.tag !== "h3")),
    "no pile carries a heading");

  const numbers = pooledCards(nodes.pool).map((item) => Number(item.textContent.replace(/\D/gu, "")));
  assert.deepEqual(numbers, [...numbers].sort((left, right) => left - right),
    "reading down each pile and on to the next stays collector order");
});

test("choosing a grouping regroups the same pool rather than changing it", (t) => {
  const nodes = openBuiltClient(t);
  draftCards(nodes, 14);
  const before = pooledCards(nodes.pool).map((item) => item.textContent).sort();

  for (const label of ["Class", "Colour", "Type"]) {
    const control = nodes["pool-grouping"].children.find((entry) => entry.textContent === label);
    control.onclick();

    assert.deepEqual(pressed(nodes), [label]);
    assert.ok(nodes.pool.children.length >= 1, label);
    assert.deepEqual(pooledCards(nodes.pool).map((item) => item.textContent).sort(), before, label);
    for (const group of nodes.pool.children) {
      const [heading] = group.children.filter((child) => child.tag === "h3");
      const [list] = group.children.filter((child) => child.tag === "ol");
      assert.ok(heading !== undefined, `${label} groups are headed`);
      assert.match(heading.textContent, /^[A-Za-z ]+ \(\d+\)$/, heading.textContent);
      assert.equal(Number(/\((\d+)\)$/.exec(heading.textContent)[1]), list.children.length, "the count is real");
      const numbers = list.children.map((item) => Number(item.textContent.replace(/\D/gu, "")));
      assert.deepEqual(numbers, [...numbers].sort((left, right) => left - right), "collector order inside a group");
    }
  }
});

test("a grouped pool survives drafting more cards into it", (t) => {
  const nodes = openBuiltClient(t);
  draftCards(nodes, 14);
  nodes["pool-grouping"].children.find((entry) => entry.textContent === "Type").onclick();
  draftCards(nodes, 14);

  assert.deepEqual(pressed(nodes), ["Type"], "the chosen grouping is kept across packs");
  assert.equal(pooledCards(nodes.pool).length, 28);
});

test("drafted cards show their own art in the pool as well as in the pack", (t) => {
  const nodes = openBuiltClient(t);
  draftCards(nodes, 14);

  for (const item of pooledCards(nodes.pool)) {
    const art = item.children.find((child) => child.tag === "img");
    assert.ok(art !== undefined, "a drafted card carries its art too");
    assert.match(art.attributes.src, new RegExp(`^${IMAGE_ORIGIN}/media/cards/normal/OMN\\d+\\.webp$`));
    assert.equal(art.attributes.alt, "");
    assert.equal(art.attributes.loading, "lazy");
    assert.equal(art.attributes.referrerpolicy, "no-referrer");
  }
});

test("the Fabrary hand-off stays hidden until there is a finished pool to hand off", (t) => {
  const nodes = openBuiltClient(t);
  nodes.restart.onclick();
  assert.equal(nodes.export.hidden, true, "nothing to export before the draft starts");

  draftCards(nodes, 20);
  assert.equal(nodes.export.hidden, true, "a part-drafted pool is not a finished one");

  draftCards(nodes, 22);
  assert.equal(nodes.export.hidden, false);
});

test("the finished export carries all forty-two drafted copies", (t) => {
  const nodes = openBuiltClient(t);
  draftCards(nodes, 42);

  const link = new URL(nodes["export-link"].attributes.href);
  assert.equal(link.origin, FABRARY_ORIGIN);
  assert.equal(link.searchParams.get("format"), "Draft");
  assert.match(link.searchParams.get("name"), /^Draft Table \d{4}-\d{2}-\d{2} \d{2}:\d{2}$/u,
    "the deck is named for the moment the draft finished");
  const identifiers = link.searchParams.get("cards").split(",");
  assert.equal(identifiers.length, 42, "one identifier per physical copy");
  assert.ok(identifiers.every((id) => /^OMN\d+$/u.test(id)), "every identifier is a real collector id");

  const counted = nodes["export-list"].value.split("\n").filter((line) => /^\d+x /u.test(line));
  assert.equal(counted.reduce((total, line) => total + Number(/^(\d+)x/u.exec(line)[1]), 0), 42);
  assert.equal(counted.length, new Set(identifiers).size, "duplicates collapse to one counted line");
  assert.match(nodes["export-list"].value, /^Name: .+\nFormat: Draft\n\nDeck cards\n/u);
});

test("a solo export keeps its finish name across renders and resets it for a fresh draft", (t) => {
  let now = new Date(2026, 7, 9, 21, 47).valueOf();
  const nodes = openBuiltClient(t, { now: () => now });
  draftCards(nodes, 42);
  const finishedName = new URL(nodes["export-link"].attributes.href).searchParams.get("name");
  assert.equal(finishedName, "Draft Table 2026-08-09 21:47");

  now = new Date(2026, 7, 10, 8, 5).valueOf();
  nodes["pool-grouping"].children.find((entry) => entry.textContent === "Type").onclick();
  assert.equal(new URL(nodes["export-link"].attributes.href).searchParams.get("name"), finishedName,
    "regrouping the same result does not rename it");
  assert.ok(nodes["export-list"].value.includes(`Name: ${finishedName}`));

  nodes.restart.onclick();
  assert.equal(nodes.export.hidden, true, "a finished pool must not outlive the draft that made it");
  draftCards(nodes, 42);
  assert.equal(new URL(nodes["export-link"].attributes.href).searchParams.get("name"),
    "Draft Table 2026-08-10 08:05", "a fresh draft captures its own completion");
});

test("copying the list reports what happened either way", (t) => {
  const nodes = openBuiltClient(t);
  draftCards(nodes, 42);

  nodes["export-copy"].onclick();
  return Promise.resolve().then(() => {
    assert.deepEqual(nodes.clipboard.written, [nodes["export-list"].value]);
    assert.equal(nodes["export-list"].selected, true, "the list is selected so a refusal is still recoverable");
    assert.equal(nodes["export-status"].textContent, "Copied.");

    nodes.clipboard.reject = true;
    nodes["export-copy"].onclick();
    return Promise.resolve().then(() => {
      assert.match(nodes["export-status"].textContent, /copy it yourself/i);
    });
  });
});

test("the build refuses a module specifier it cannot resolve inside the workspace", (t) => {
  const entry = join(mkdtempSync(join(tmpdir(), "draft-table-web-entry-")), "entry.ts");
  t.after(() => { rmSync(dirname(entry), { recursive: true, force: true }); cleanDist(); });
  writeFileSync(entry, 'import { readFile } from "node:fs/promises";\nconsole.log(readFile);\n');

  assert.throws(
    () => execFileSync("node", ["scripts/build-static.mjs"], {
      cwd: file(""), stdio: "pipe", env: { ...process.env, DRAFT_TABLE_WEB_ENTRY: entry }
    }),
    /node:fs\/promises/
  );
});

/** A scripted room server: a fake fetch for creation and a fake socket the test speaks through. */
const openRoomWorld = (t, options = {}) => {
  const storage = options.storage ?? new Map();
  const nodes = openBuiltClient(t, { ...options, storage });
  const world = { fetches: [], sockets: [], storage };
  const previous = {
    fetch: globalThis.fetch,
    WebSocket: globalThis.WebSocket,
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    setInterval: globalThis.setInterval,
    clearInterval: globalThis.clearInterval
  };
  globalThis.fetch = async (path, init) => {
    world.fetches.push({ path, init });
    return { status: 201, json: async () => ({ code: "A1B2C3D4", hostClaim: "claim-of-the-host" }) };
  };
  globalThis.WebSocket = class {
    constructor(url) {
      this.url = url;
      this.sent = [];
      this.onopen = null;
      this.onmessage = null;
      this.onclose = null;
      world.sockets.push(this);
    }
    send(data) { this.sent.push(JSON.parse(data)); }
    close() {}
  };
  globalThis.setTimeout = () => 0;
  globalThis.clearTimeout = () => {};
  globalThis.setInterval = () => 0;
  globalThis.clearInterval = () => {};
  t.after(() => {
    globalThis.fetch = previous.fetch;
    globalThis.WebSocket = previous.WebSocket;
    globalThis.setTimeout = previous.setTimeout;
    globalThis.clearTimeout = previous.clearTimeout;
    globalThis.setInterval = previous.setInterval;
    globalThis.clearInterval = previous.clearInterval;
  });
  const serve = (socket, type, payload, extra = {}) => {
    socket.onmessage({ data: JSON.stringify({
      protocolVersion: 1, stateVersion: extra.stateVersion ?? 1, type,
      ...(extra.commandId === undefined ? {} : { commandId: extra.commandId }),
      serverNow: 1_000, payload
    }) });
  };
  return { nodes, world, serve };
};

const flush = () => new Promise((resolve) => { setImmediate(resolve); });

test("creating a room walks the page into a live lobby and stands the solo table down", async (t) => {
  const { nodes, world, serve } = openRoomWorld(t);
  nodes["create-name"].value = "  Jake  ";
  nodes["create-timers"].checked = true;
  nodes["create-pool-hidden"].checked = true;
  nodes["create-spectators"].checked = true;
  nodes["create-form"].onsubmit({ preventDefault: () => {} });
  await flush();

  assert.equal(world.fetches[0].path, "/api/rooms");
  const minted = JSON.parse(world.fetches[0].init.body).password;
  assert.match(minted, /^[0-9A-HJKMNP-TV-Z]{8}$/u,
    "every room gets a minted password: eight unambiguous symbols, chosen by nobody");
  const socket = world.sockets[0];
  assert.equal(socket.url, "wss://draft.test/api/rooms/A1B2C3D4/socket");
  socket.onopen();
  const [hello] = socket.sent;
  assert.equal(hello.type, "hello");
  assert.equal(hello.payload.hostClaim, "claim-of-the-host");
  assert.equal(hello.payload.name, "Jake", "the host's own name travels trimmed, like a joiner's");
  assert.equal(hello.payload.password, minted, "the host says hello with the password it minted");

  serve(socket, "hello_ack", { credential: "issued", self: { id: "p1", name: "Drafter 1", host: true, connected: true, seat: 0 } }, { commandId: hello.commandId });
  serve(socket, "snapshot", {
    phase: "lobby",
    config: {},
    passwordProtected: false,
    participants: [{ id: "p1", name: "Drafter 1", host: true, connected: true, seat: 0 }],
    feed: [],
    self: "p1"
  });

  assert.equal(nodes["room-lobby"].hidden, false, "the lobby is on screen");
  assert.equal(nodes["room-forms"].hidden, true);
  assert.equal(nodes["solo-table"].hidden, true, "the solo table stood down");
  assert.equal(nodes["pack-section"].hidden, true, "the table sections wait behind the lobby");
  assert.equal(nodes["pool-section"].hidden, true);
  assert.equal(nodes.pack.children.length, 0, "no stale solo card lurks clickable under the lobby");
  assert.equal(nodes.export.hidden, true);
  assert.equal(nodes["room-code"].textContent, "A1B2C3D4");
  assert.equal(nodes["room-password"].hidden, false, "the password is on the lobby wall for the host to read out");
  assert.equal(nodes["room-password"].textContent, `Password: ${minted}`);
  assert.equal(nodes["lobby-seats"].children[0].children[0].textContent, "Drafter 1 (host)");
  assert.equal(nodes["lobby-start"].hidden, false, "the host sees the start control");
  assert.deepEqual([...world.storage.keys()], ["draft-table:credential:A1B2C3D4"],
    "the credential is the only thing the browser keeps - the password lives in memory and the link");
  assert.equal(world.storage.get("draft-table:credential:A1B2C3D4"), "issued", "the issued credential is kept");

  serve(socket, "snapshot", {
    phase: "lobby", config: {}, passwordProtected: false,
    participants: [
      { id: "p1", name: "Drafter 1", host: false, connected: true, seat: 0 },
      { id: "p2", name: "The Host", host: true, connected: true, seat: 1 }
    ],
    feed: [], self: "p1"
  }, { stateVersion: 2 });
  assert.equal(nodes["lobby-start"].hidden, true, "a guest sees no start control");
  assert.equal(nodes["lobby-randomize"].hidden, true, "nor the shuffle");

});

test("a started room deals the pack onto the same table and clicking a card queues it", async (t) => {
  const { nodes, world, serve } = openRoomWorld(t);
  nodes["create-form"].onsubmit({ preventDefault: () => {} });
  await flush();
  const socket = world.sockets[0];
  socket.onopen();
  const [hello] = socket.sent;
  serve(socket, "hello_ack", { self: { id: "p1", name: "Drafter 1", host: true, connected: true, seat: 0 } }, { commandId: hello.commandId });
  serve(socket, "snapshot", {
    phase: "lobby", config: {}, passwordProtected: false,
    participants: [{ id: "p1", name: "Drafter 1", host: true, connected: true, seat: 0 }],
    feed: [], self: "p1"
  });

  serve(socket, "phase_changed", {
    phase: "picking", status: "picking", round: 1, pick: 1, passDirection: "left", packSize: 3,
    seats: [{ seatId: "seat-1", participantId: "p1", connected: true, hasQueued: false }]
  }, { stateVersion: 2 });
  serve(socket, "private_pack_pool", {
    seatId: "seat-1",
    pack: { id: "r1s1", cards: [
      { instanceId: "r1s1-0", cardId: "UNKNOWN1" },
      { instanceId: "r1s1-1", cardId: "UNKNOWN2" },
      { instanceId: "r1s1-2", cardId: "UNKNOWN3" }
    ] },
    pool: null,
    queued: null
  }, { stateVersion: 2 });

  assert.equal(nodes["pack-section"].hidden, false, "the table sections return for the draft");
  assert.equal(nodes["pool-section"].hidden, false);
  assert.equal(nodes.pack.children.length, 3, "the room's pack landed on the shared table");
  assert.match(nodes.status.textContent, /Round 1, pick 1/);
  assert.equal(nodes.pool.children[0].className, "deck",
    "a room's hidden pool is the same deck of backs");
  assert.equal(nodes["pool-count"].textContent, "0", "no picks banked at round 1, pick 1");

  // A deadline learned from a snapshot alone must still fill the bar from what remains now.
  serve(socket, "snapshot", {
    phase: "picking", config: {}, passwordProtected: false,
    participants: [{ id: "p1", name: "Drafter 1", host: true, connected: true, seat: 0 }],
    feed: [], self: "p1",
    draft: {
      status: "picking", round: 1, pick: 1, passDirection: "left", packSize: 3,
      seats: [{ seatId: "seat-1", participantId: "p1", connected: true, hasQueued: false }]
    },
    deadlineAt: 51_000
  }, { stateVersion: 3 });
  assert.equal(nodes["room-deadline"].hidden, false);
  assert.ok(Number(nodes["deadline-bar"].value) > 900,
    "the bar measures from what remained at arrival, not from an empty total");

  nodes.pack.children[1].onclick();
  const queued = socket.sent.at(-1);
  assert.equal(queued.type, "queue_pick");
  assert.deepEqual(queued.payload, { round: 1, pick: 1, cardInstanceId: "r1s1-1" });
});

test("the room caption stays live without a timer and acceleration reduces the existing bar", async (t) => {
  const { nodes, world, serve } = openRoomWorld(t);
  nodes["create-form"].onsubmit({ preventDefault: () => {} });
  await flush();
  const socket = world.sockets[0];
  socket.onopen();
  const [hello] = socket.sent;
  serve(socket, "hello_ack", {
    self: { id: "p1", name: "Drafter 1", host: true, connected: true, seat: 0 }
  }, { commandId: hello.commandId });
  serve(socket, "snapshot", {
    phase: "picking", config: { timers: true }, passwordProtected: false,
    participants: [{ id: "p1", name: "Drafter 1", host: true, connected: true, seat: 0 }],
    feed: [], self: "p1",
    draft: {
      status: "picking", round: 1, pick: 2, passDirection: "left", packSize: 13,
      seats: [{ seatId: "seat-1", participantId: "p1", connected: true, hasQueued: false }]
    },
    deadlineAt: 51_000
  }, { stateVersion: 2 });

  assert.equal(nodes["deadline-label"].textContent, "Pack 1 · Pick 2 · 0/1 picked");
  const fullBar = Number(nodes["deadline-bar"].value);
  serve(socket, "queue_status_changed", { seatId: "seat-1", hasQueued: true }, { stateVersion: 3 });
  serve(socket, "deadline_changed", {
    phase: "picking", deadlineAt: 6_000, accelerated: true
  }, { stateVersion: 4 });
  assert.equal(nodes["deadline-label"].textContent, "Pack 1 · Pick 2 · 1/1 picked");
  assert.ok(Number(nodes["deadline-bar"].value) < fullBar / 2,
    "the five-second confirmation is a remaining sliver of the original clock, not a fresh full bar");

  serve(socket, "deadline_changed", { phase: "picking", deadlineAt: null }, { stateVersion: 5 });
  assert.equal(nodes["room-deadline"].hidden, false, "untimed picking keeps the live caption");
  assert.equal(nodes["deadline-bar"].hidden, true, "only the countdown disappears without a deadline");
  serve(socket, "phase_changed", {
    phase: "review", status: "review", round: 2, pick: 1, packSize: 14, passDirection: "right",
    seats: [{ seatId: "seat-1", participantId: "p1", connected: true, hasQueued: false }]
  }, { stateVersion: 6 });
  assert.equal(nodes["deadline-label"].textContent, "Pack 1 review");
  assert.equal(nodes["pack-title"].hidden, false, "the review title is the only visible pack heading");
  assert.equal(nodes.status.className, "visually-hidden", "the detailed status remains available to screen readers");
});

test("a room phase change clears a hovered review card preview", async (t) => {
  const { nodes, world, serve } = openRoomWorld(t);
  nodes["create-form"].onsubmit({ preventDefault: () => {} });
  await flush();
  const socket = world.sockets[0];
  socket.onopen();
  const [hello] = socket.sent;
  serve(socket, "hello_ack", {
    self: { id: "p1", name: "Drafter 1", host: true, connected: true, seat: 0 }
  }, { commandId: hello.commandId });
  serve(socket, "snapshot", {
    phase: "review", config: {}, passwordProtected: false,
    participants: [{ id: "p1", name: "Drafter 1", host: true, connected: true, seat: 0 }],
    feed: [], self: "p1",
    draft: {
      status: "review", round: 2, pick: 1, passDirection: "right", packSize: 14,
      seats: [{ seatId: "seat-1", participantId: "p1", connected: true, hasQueued: false }]
    },
    deadlineAt: null
  });
  serve(socket, "private_pack_pool", {
    seatId: "seat-1", pack: null,
    pool: [{ instanceId: "r1s1-0", cardId: "OMN092" }], queued: null
  });

  const preview = nodes["card-preview"];
  const [card] = pooledCards(nodes.pool);
  card.onmouseenter({ clientX: 100, clientY: 60 });
  assert.equal(preview.hidden, false, "review art is visible while its card owns the hover");
  assert.equal(preview.children.length, 1);

  serve(socket, "phase_changed", {
    phase: "picking", status: "picking", round: 2, pick: 1, passDirection: "right", packSize: 14,
    seats: [{ seatId: "seat-1", participantId: "p1", connected: true, hasQueued: false }]
  }, { stateVersion: 2 });
  serve(socket, "private_pack_pool", {
    seatId: "seat-1", pack: { id: "r2s1", cards: [] }, pool: null, queued: null
  }, { stateVersion: 2 });

  assert.equal(preview.hidden, true, "the phase render hides the preview without a pointer event");
  assert.equal(preview.children.length, 0, "the vanished review card leaves no preview art behind");
  assert.equal(nodes.pool.children[0].className, "deck", "the next picking phase has a face-down pool");
});

test("the page opens at the door: forms and solo start, no table, no results", (t) => {
  const nodes = openBuiltClient(t);
  assert.equal(nodes.rooms.hidden, false, "the create and join forms greet you");
  assert.equal(nodes["solo-table"].hidden, false, "so does the solo start");
  assert.equal(nodes["pack-section"].hidden, true, "the table is not on this page");
  assert.equal(nodes["pool-section"].hidden, true);
  assert.equal(nodes.export.hidden, true, "nor the results");
});

test("dealing a solo draft turns the page to the table, away from the door", (t) => {
  const nodes = openBuiltClient(t);
  nodes.restart.onclick();
  assert.equal(nodes["pack-section"].hidden, false);
  assert.equal(nodes["pool-section"].hidden, false);
  assert.equal(nodes.rooms.hidden, true, "the join and create forms are a different page");
  assert.equal(nodes["solo-table"].hidden, true);
  assert.equal(nodes.pack.children.length, 14);
});

test("a finished draft turns the page to the results, away from the table", (t) => {
  const nodes = openBuiltClient(t);
  nodes.restart.onclick();
  draftCards(nodes, 42);

  assert.equal(nodes["pack-section"].hidden, true, "the table's part is done");
  assert.equal(nodes["pool-section"].hidden, false, "the pool is the result");
  assert.equal(nodes.export.hidden, false, "and the Fabrary hand-off lives here");
  assert.equal(nodes["play-again"].hidden, false);
  assert.equal(nodes.rooms.hidden, true, "the door is still a different page");

  nodes["play-again"].onclick();
  assert.equal(nodes["pack-section"].hidden, false, "playing again returns to the table");
  assert.equal(nodes.export.hidden, true);
  assert.equal(nodes.pack.children.length, 14);
});

test("a completed room keeps its finish name across results renders", async (t) => {
  let now = new Date(2026, 7, 9, 21, 47).valueOf();
  const { nodes, world, serve } = openRoomWorld(t, { now: () => now });
  nodes["create-form"].onsubmit({ preventDefault: () => {} });
  await flush();
  const socket = world.sockets[0];
  socket.onopen();
  const [hello] = socket.sent;
  serve(socket, "hello_ack", { self: { id: "p1", name: "Drafter 1", host: true, connected: true, seat: 0 } }, { commandId: hello.commandId });
  serve(socket, "snapshot", {
    phase: "lobby", config: {}, passwordProtected: false,
    participants: [{ id: "p1", name: "Drafter 1", host: true, connected: true, seat: 0 }],
    feed: [], self: "p1"
  });
  assert.equal(nodes["room-controls"].hidden, false, "the way out is always on screen in a room");
  // The shell ships the sidebar export hidden; the stub starts everything visible.
  nodes["room-export"].hidden = true;
  assert.equal(nodes["room-leave"].hidden, false, "the lobby's sidebar action is Leave");

  serve(socket, "phase_changed", {
    phase: "complete", status: "complete", round: 3, pick: 13, passDirection: "left", packSize: 0,
    seats: [{ seatId: "seat-1", participantId: "p1", connected: true, hasQueued: false }]
  }, { stateVersion: 2 });
  now = new Date(2026, 7, 10, 8, 5).valueOf();
  serve(socket, "private_pack_pool", {
    seatId: "seat-1",
    pack: null,
    pool: [{ instanceId: "r1s1-0", cardId: "UNKNOWN1" }],
    queued: null
  }, { stateVersion: 2 });

  assert.equal(nodes["pack-section"].hidden, true, "no table on the results page");
  assert.equal(nodes["pool-section"].hidden, false);
  assert.equal(nodes.export.hidden, false, "the Fabrary hand-off lives here");
  assert.equal(nodes.rooms.hidden, true);
  assert.equal(nodes["play-again"].hidden, true, "leaving, not redealing, is the room's way out");
  assert.equal(nodes["room-export"].hidden, false,
    "the blue export stands under the chat for anyone who misses that the page scrolls");
  assert.equal(nodes["room-leave"].hidden, true, "it takes the spot Leave held");
  assert.equal(nodes["room-export"].attributes.href, nodes["export-link"].attributes.href,
    "both export doors open the same pre-filled import");
  const finishedName = new URL(nodes["export-link"].attributes.href).searchParams.get("name");
  assert.equal(finishedName, "Draft Table 2026-08-09 21:47");

  now = new Date(2026, 7, 11, 9, 6).valueOf();
  nodes["pool-grouping"].children.find((entry) => entry.textContent === "Type").onclick();
  assert.equal(new URL(nodes["export-link"].attributes.href).searchParams.get("name"), finishedName,
    "regrouping the same room result does not rename it");
  assert.ok(nodes["export-list"].value.includes(`Name: ${finishedName}`));

  serve(socket, "room_closed", { reason: "expired" }, { stateVersion: 3 });
  assert.equal(nodes["room-export"].hidden, true, "ending the room puts its export away");
  assert.equal(nodes["room-leave"].hidden, false, "ending the room restores the ordinary Leave control");
});

test("a live room offers its invite link - the page's own address with the password aboard", async (t) => {
  const { nodes, world, serve } = openRoomWorld(t);
  nodes["create-form"].onsubmit({ preventDefault: () => {} });
  await flush();
  const minted = JSON.parse(world.fetches[0].init.body).password;
  const socket = world.sockets[0];
  socket.onopen();
  const [hello] = socket.sent;
  serve(socket, "hello_ack", { self: { id: "p1", name: "Drafter 1", host: true, connected: true, seat: 0 } }, { commandId: hello.commandId });
  serve(socket, "snapshot", {
    phase: "lobby", config: {}, passwordProtected: true,
    participants: [{ id: "p1", name: "Drafter 1", host: true, connected: true, seat: 0 }],
    feed: [], self: "p1"
  });

  const [address, copy] = nodes["room-share"].children;
  assert.equal(address.tag, "input");
  assert.equal(address.value, `https://draft.test/?join=A1B2C3D4#key=${minted}`,
    "the invite carries the password in the fragment, which never leaves the browser");
  assert.equal(address.attributes.readonly, "");

  copy.onclick();
  await flush();
  assert.deepEqual(nodes.clipboard.written, [`https://draft.test/?join=A1B2C3D4#key=${minted}`]);
  assert.equal(address.selected, true, "the link stays selectable when copying is refused");
});

test("opening an invite link fills the join form, however the code was spelled", (t) => {
  const { nodes } = openRoomWorld(t, { location: { search: "?join=a1b2-c3d4", hash: "#key=q9rs-t2vw" } });

  assert.equal(nodes["join-code"].value, "A1B2C3D4", "the code arrives canonical");
  assert.equal(nodes["join-password"].value, "Q9RST2VW", "the password rides the link, read as forgivingly as the code");
  assert.equal(nodes["join-name"].focused, true, "the name field is the one thing left to offer");
  assert.match(nodes["room-status"].textContent, /invited to room A1B2C3D4/);
  assert.equal(nodes.rooms.hidden, false, "the door is the page an invite opens on");
});

test("a reload never digs a password out of browser storage", (t) => {
  // Even a password somehow sitting in storage is dead data: the door asks, or the link carries.
  const storage = new Map([["draft-table:password:A1B2C3D4", "Q9RST2VW"]]);
  const { nodes, world } = openRoomWorld(t, {
    storage, location: { search: "?join=a1b2-c3d4", hash: "" }
  });

  assert.equal(nodes["join-password"].value, "", "the reloaded door asks; it does not remember");
  nodes["join-form"].onsubmit({ preventDefault: () => {} });
  const socket = world.sockets[0];
  socket.onopen();
  assert.equal(socket.sent[0].payload.password, undefined, "no stored key ever authenticates a join");
});

test("a missing room password refusal returns to the intact door and prompts for it", (t) => {
  const { nodes, world } = openRoomWorld(t);
  nodes["join-code"].value = "a1b2-c3d4";
  nodes["join-name"].value = "Returning drafter";
  nodes["join-form"].onsubmit({ preventDefault: () => {} });

  const socket = world.sockets[0];
  socket.onopen();
  assert.equal(socket.sent[0].payload.password, undefined, "an empty password is not invented or restored");
  socket.onclose({ code: 4001, reason: "wrong_password" });

  assert.equal(nodes["join-code"].value, "a1b2-c3d4", "the code stays exactly as typed");
  assert.equal(nodes["join-name"].value, "Returning drafter", "the join form remains intact");
  assert.equal(nodes["join-password"].focused, true, "the password field receives focus");
  assert.equal(nodes["room-status"].textContent, "Password required. Enter the room password to join.");
  assert.deepEqual([...world.storage], [], "no password is invented or stored before the gate accepts one");
});

test("typed code passwords use Crockford spelling while other passwords pass through raw", async (t) => {
  await t.test("code-shaped", (inner) => {
    const { nodes, world } = openRoomWorld(inner);
    nodes["join-code"].value = "A1B2C3D4";
    nodes["join-password"].value = "o1il-2345";
    nodes["join-form"].onsubmit({ preventDefault: () => {} });
    world.sockets[0].onopen();
    assert.equal(world.sockets[0].sent[0].payload.password, "01112345");
  });
  await t.test("not code-shaped", (inner) => {
    const { nodes, world } = openRoomWorld(inner);
    nodes["join-code"].value = "A1B2C3D4";
    nodes["join-password"].value = "legacy secret!";
    nodes["join-form"].onsubmit({ preventDefault: () => {} });
    world.sockets[0].onopen();
    assert.equal(world.sockets[0].sent[0].payload.password, "legacy secret!");
  });
});

test("a hand-typed rejected password reaches the incorrect-password screen", (t) => {
  const { nodes, world } = openRoomWorld(t);
  nodes["join-code"].value = "A1B2C3D4";
  nodes["join-password"].value = "Q9RST2VW";
  nodes["join-form"].onsubmit({ preventDefault: () => {} });

  const socket = world.sockets[0];
  socket.onopen();
  socket.onclose({ code: 4001, reason: "wrong_password" });

  assert.equal(nodes["room-status"].textContent, "Incorrect password.");
  assert.equal(nodes["join-password"].focused, true);
  assert.deepEqual([...world.storage], [], "a rejected password is not remembered");
});

test("a rejected invite-link password preserves the door and reports an incorrect password", (t) => {
  const { nodes, world } = openRoomWorld(t, {
    location: { search: "?join=a1b2-c3d4", hash: "#key=q9rs-t2vw" }
  });
  nodes["join-form"].onsubmit({ preventDefault: () => {} });

  const socket = world.sockets[0];
  socket.onopen();
  assert.equal(socket.sent[0].payload.password, "Q9RST2VW");
  socket.onclose({ code: 4001, reason: "wrong_password" });

  assert.equal(nodes["join-code"].value, "A1B2C3D4");
  assert.equal(nodes["join-password"].value, "Q9RST2VW");
  assert.equal(nodes["join-password"].focused, true);
  assert.equal(nodes["room-status"].textContent, "Incorrect password.");
});

test("an arbitrary password survives the invite link and the returning hello byte for byte", async (t) => {
  const password = "open sesame & hash# equals= percent%";
  let invite = "";

  await t.test("link", (inner) => {
    const { nodes, world } = openRoomWorld(inner);
    nodes["join-code"].value = "A1B2C3D4";
    nodes["join-password"].value = password;
    nodes["join-form"].onsubmit({ preventDefault: () => {} });
    world.sockets[0].onopen();

    assert.equal(world.sockets[0].sent[0].payload.password, password);
    invite = nodes["room-share"].children[0].value;
    assert.equal(invite,
      "https://draft.test/?join=A1B2C3D4#key=open%20sesame%20%26%20hash%23%20equals%3D%20percent%25");
  });

  await t.test("return", (inner) => {
    const url = new URL(invite);
    const { nodes, world } = openRoomWorld(inner, {
      location: { search: url.search, hash: url.hash }
    });

    assert.equal(nodes["join-password"].value, password);
    assert.ok(!JSON.stringify(Object.values(nodes).map((node) => node.textContent ?? "")).includes(password),
      "the password remains an inert input value");
    nodes["join-form"].onsubmit({ preventDefault: () => {} });
    world.sockets[0].onopen();
    assert.equal(world.sockets[0].sent[0].payload.password, password);
  });
});

test("a link that does not hold a real code changes nothing and is never echoed", (t) => {
  const { nodes } = openRoomWorld(t, { location: { search: "?join=UUUUUUUU" } });

  assert.equal(nodes["join-code"].value, "", "the form stays untouched");
  assert.equal(nodes["room-status"].textContent, "");
  assert.ok(!JSON.stringify(Object.values(nodes).map((node) => node.textContent ?? "")).includes("UUUUUUUU"),
    "the rejected text appears nowhere on the page");
});

/** A lobby of three - the host seated first, a guest beside them, one spectator. */
const lobbyOfThree = async (t, { selfId = "p1", selfHost = true } = {}) => {
  const opened = openRoomWorld(t);
  const { nodes, world, serve } = opened;
  nodes["create-form"].onsubmit({ preventDefault: () => {} });
  await flush();
  const socket = world.sockets[0];
  socket.onopen();
  const [helloFrame] = socket.sent;
  serve(socket, "hello_ack", { self: { id: selfId, name: "Self", host: selfHost, connected: true, seat: null } }, { commandId: helloFrame.commandId });
  serve(socket, "snapshot", {
    phase: "lobby", config: {}, passwordProtected: false,
    participants: [
      { id: "p1", name: "Drafter 1", host: true, connected: true, seat: 0 },
      { id: "p2", name: "Second Mate", host: false, connected: true, seat: 1 },
      { id: "p3", name: "Onlooker", host: false, connected: true, seat: null }
    ],
    feed: [], self: selfId
  });
  return { ...opened, socket };
};

const sentMoves = (socket) => socket.sent.filter((frame) => frame.type === "move_participant");
const sentRemovals = (socket) => socket.sent.filter((frame) => frame.type === "remove_participant");

test("the host drags a drafter onto another seat and the room hears the exact move", async (t) => {
  const { nodes, socket } = await lobbyOfThree(t);
  const seats = nodes["lobby-seats"].children;

  assert.equal(seats[0].attributes.draggable, "true", "an occupied row lifts");
  assert.equal(seats[3].attributes.draggable, undefined, "an empty seat does not");

  seats[0].ondragstart({ dataTransfer: { setData: () => {} } });
  seats[3].ondrop({ preventDefault: () => {} });
  assert.deepEqual(sentMoves(socket).map((frame) => frame.payload),
    [{ participantId: "p1", destination: 3 }]);
});

test("dropping a drafter on the spectator row unseats them", async (t) => {
  const { nodes, socket } = await lobbyOfThree(t);

  nodes["lobby-seats"].children[1].ondragstart({ dataTransfer: { setData: () => {} } });
  nodes["lobby-spectators"].ondrop({ preventDefault: () => {} });
  assert.deepEqual(sentMoves(socket).map((frame) => frame.payload),
    [{ participantId: "p2", destination: "spectators" }]);
});

test("dropping a bot on the spectator row removes it instead of moving it", async (t) => {
  const { nodes, socket, serve } = await lobbyOfThree(t);
  serve(socket, "participants_changed", { participants: [
    { id: "p1", name: "Drafter 1", host: true, connected: true, seat: 0 },
    { id: "p2", name: "Second Mate", host: false, connected: true, seat: 1 },
    { id: "p3", name: "Onlooker", host: false, connected: true, seat: null },
    { id: "b1", name: "Bot 1", host: false, connected: false, seat: 2, bot: true }
  ] }, { stateVersion: 2 });

  nodes["lobby-seats"].children[2].ondragstart({ dataTransfer: { setData: () => {} } });
  nodes["lobby-spectators"].ondrop({ preventDefault: () => {} });

  assert.deepEqual(sentRemovals(socket).map((frame) => frame.payload), [{ participantId: "b1" }]);
  assert.deepEqual(sentMoves(socket), [], "the bot is never sent toward the spectator rail");
});

test("the picker beside each name makes the same moves without a mouse", async (t) => {
  const { nodes, socket } = await lobbyOfThree(t);
  const guestRow = nodes["lobby-seats"].children[1];
  const picker = guestRow.children.find((child) => child.tag === "select");

  assert.equal(picker.value, "1", "the picker starts on the current seat");
  picker.value = "4";
  picker.onchange();
  const spectatorPicker = nodes["lobby-spectators"].children[0].children
    .find((child) => child.tag === "select");
  assert.equal(spectatorPicker.value, "spectators");
  spectatorPicker.value = "0";
  spectatorPicker.onchange();

  assert.deepEqual(sentMoves(socket).map((frame) => frame.payload), [
    { participantId: "p2", destination: 4 },
    { participantId: "p3", destination: 0 }
  ]);
});

test("a drag that ends nowhere moves nobody", async (t) => {
  const { nodes, socket } = await lobbyOfThree(t);
  const seats = nodes["lobby-seats"].children;

  seats[0].ondragstart({ dataTransfer: { setData: () => {} } });
  seats[0].ondragend();
  seats[3].ondrop({ preventDefault: () => {} });
  assert.deepEqual(sentMoves(socket), [], "the finished drag left nothing to drop");
});

test("a guest's lobby offers exactly their own move: their row, the open seats, the rail", async (t) => {
  const { nodes, socket } = await lobbyOfThree(t, { selfId: "p2", selfHost: false });
  const seats = nodes["lobby-seats"].children;

  assert.equal(seats[0].attributes.draggable, undefined, "another person's row does not lift");
  assert.equal(seats[0].ondrop, undefined, "another person's seat catches nothing");
  assert.ok(seats[0].children.every((child) => child.tag !== "select"), "and carries no picker");

  const own = seats[1];
  assert.equal(own.attributes.draggable, "true", "your own row lifts");
  const picker = own.children.find((child) => child.tag === "select");
  assert.deepEqual(picker.children.map((option) => option.attributes.value),
    ["1", "2", "3", "4", "5", "6", "7", "spectators"],
    "the picker offers your seat, the open seats, and the rail - never a person's seat, never remove");

  own.ondragstart({ dataTransfer: { setData: () => {} } });
  seats[3].ondrop({ preventDefault: () => {} });
  assert.deepEqual(sentMoves(socket).map((frame) => frame.payload),
    [{ participantId: "p2", destination: 3 }]);
});

test("a guest can claim a bot's seat, and the ladder shows it as open", async (t) => {
  const { nodes, socket, serve } = await lobbyOfThree(t, { selfId: "p2", selfHost: false });
  serve(socket, "participants_changed", { participants: [
    { id: "p1", name: "Drafter 1", host: true, connected: true, seat: 0 },
    { id: "p2", name: "Second Mate", host: false, connected: true, seat: 1 },
    { id: "p3", name: "Onlooker", host: false, connected: true, seat: null },
    { id: "b1", name: "Bot 1", host: false, connected: false, seat: 2, bot: true }
  ] }, { stateVersion: 2 });

  const seats = nodes["lobby-seats"].children;
  assert.notEqual(seats[2].ondrop, undefined, "a bot's seat catches a drop like an empty one");
  const picker = seats[1].children.find((child) => child.tag === "select");
  assert.ok(picker.children.some((option) => option.attributes.value === "2"),
    "the picker offers the bot's seat");
  picker.value = "2";
  picker.onchange();
  assert.deepEqual(sentMoves(socket).map((frame) => frame.payload),
    [{ participantId: "p2", destination: 2 }]);
});

test("frames that change nothing about the people leave the lobby rows alone", async (t) => {
  const { nodes, serve, socket } = await lobbyOfThree(t);
  const rowBefore = nodes["lobby-seats"].children[0];

  serve(socket, "deadline_changed", { phase: "lobby", deadlineAt: null }, { stateVersion: 2 });
  assert.equal(nodes["lobby-seats"].children[0], rowBefore,
    "an untouched lobby keeps its very nodes, so an open picker stays open");
});

test("a genuine change mid-pick hands focus back to the same participant's fresh picker", async (t) => {
  const { nodes, serve, socket } = await lobbyOfThree(t);
  const oldPicker = nodes["lobby-seats"].children[1].children.find((child) => child.tag === "select");
  oldPicker.focus();

  serve(socket, "participants_changed", { participants: [
    { id: "p1", name: "Drafter 1", host: true, connected: true, seat: 0 },
    { id: "p2", name: "Second Mate", host: false, connected: true, seat: 1 },
    { id: "p3", name: "Onlooker", host: false, connected: true, seat: null },
    { id: "p4", name: "Latecomer", host: false, connected: true, seat: 2 }
  ] }, { stateVersion: 2 });

  const newPicker = nodes["lobby-seats"].children[1].children.find((child) => child.tag === "select");
  assert.notEqual(newPicker, oldPicker, "the rows really were rebuilt");
  assert.equal(newPicker.focused, true, "and the keyboard did not fall on the page body");
});

test("the room's sounds: the door unlocks them, a fresh pack beeps, the last seconds tick", async (t) => {
  const { nodes, world, serve } = openRoomWorld(t);
  const audio = { instances: [] };
  const previousAudio = Object.getOwnPropertyDescriptor(globalThis, "AudioContext");
  globalThis.AudioContext = class {
    constructor() {
      this.currentTime = 0;
      this.state = "suspended";
      this.resumes = 0;
      this.oscillators = [];
      this.destination = {};
      audio.instances.push(this);
    }
    resume() { this.resumes += 1; this.state = "running"; }
    createOscillator() {
      const context = this;
      return {
        type: "sine",
        frequency: { setValueAtTime: () => {}, linearRampToValueAtTime: () => {} },
        connect: () => {},
        start(at) { this.startedAt = at ?? context.currentTime; context.oscillators.push(this); },
        stop: () => {}
      };
    }
    createGain() {
      return { gain: { setValueAtTime: () => {}, linearRampToValueAtTime: () => {} }, connect: () => {} };
    }
  };
  t.after(() => {
    if (previousAudio === undefined) delete globalThis.AudioContext;
    else Object.defineProperty(globalThis, "AudioContext", previousAudio);
  });

  nodes["create-form"].onsubmit({ preventDefault: () => {} });
  await flush();
  const [context] = audio.instances;
  assert.ok(context !== undefined, "the door click opens the audio context inside the gesture");
  assert.equal(context.resumes, 1, "and resumes it before any await can lose the activation");

  const socket = world.sockets[0];
  socket.onopen();
  const [hello] = socket.sent;
  serve(socket, "hello_ack", { self: { id: "p1", name: "Drafter 1", host: true, connected: true, seat: 0 } }, { commandId: hello.commandId });
  serve(socket, "snapshot", {
    phase: "lobby", config: {}, passwordProtected: false,
    participants: [{ id: "p1", name: "Drafter 1", host: true, connected: true, seat: 0 }],
    feed: [], self: "p1"
  });
  assert.equal(context.oscillators.length, 0, "a quiet lobby has nothing to say");

  serve(socket, "feed_appended", { event: { at: 1, type: "join", name: "Second" } }, { stateVersion: 2 });
  assert.equal(context.oscillators.length, 1, "a story line pops");

  serve(socket, "phase_changed", {
    phase: "picking", status: "picking", round: 1, pick: 1, passDirection: "left", packSize: 3,
    seats: [{ seatId: "seat-1", participantId: "p1", connected: true, hasQueued: false }]
  }, { stateVersion: 3 });
  serve(socket, "private_pack_pool", {
    seatId: "seat-1",
    pack: { id: "r1s1", cards: [{ instanceId: "a", cardId: "A" }] },
    pool: null, queued: null
  }, { stateVersion: 3 });
  assert.equal(context.oscillators.length, 2, "a fresh pack in hand beeps");

  serve(socket, "private_pack_pool", {
    seatId: "seat-1",
    pack: { id: "r1s1", cards: [{ instanceId: "a", cardId: "A" }] },
    pool: null, queued: null
  }, { stateVersion: 4 });
  assert.equal(context.oscillators.length, 2, "the same pack served again stays quiet");

  serve(socket, "deadline_changed", { phase: "picking", deadlineAt: 4_200 }, { stateVersion: 5 });
  const ticks = context.oscillators.length - 2;
  assert.ok(ticks >= 2 && ticks <= 3,
    `the closing seconds are scheduled ahead on the audio clock (got ${ticks})`);
  assert.ok(context.oscillators.slice(2).every((tick) => tick.startedAt > context.currentTime),
    "every tick waits for its own second; none plays immediately");
});

test("the room tells its story: history on arrival, new lines as they happen", async (t) => {
  const { nodes, serve, socket } = await lobbyOfThree(t);

  assert.equal(nodes["room-story"].hidden, false, "the story box lives wherever the room does");
  serve(socket, "snapshot", {
    phase: "lobby", config: {}, passwordProtected: false,
    participants: [{ id: "p1", name: "Drafter 1", host: true, connected: true, seat: 0 }],
    feed: [
      { at: 1, type: "join", name: "Drafter 1" },
      { at: 2, type: "join", name: "Second Mate" }
    ],
    self: "p1"
  }, { stateVersion: 2 });
  assert.deepEqual(nodes["room-feed"].children.map((line) => line.textContent),
    ["Drafter 1 joined.", "Second Mate joined."], "the snapshot's history is the box's opening state");

  serve(socket, "feed_appended", { event: { at: 3, type: "seats", name: "Drafter 1" } }, { stateVersion: 3 });
  serve(socket, "feed_appended", { event: { at: 4, type: "leave", name: "Second Mate" } }, { stateVersion: 4 });
  assert.deepEqual(nodes["room-feed"].children.slice(-2).map((line) => line.textContent),
    ["Drafter 1 rearranged the seats.", "Second Mate left."]);

  const linesBefore = nodes["room-feed"].children.length;
  serve(socket, "feed_appended", { event: { at: 5, type: "unheard-of", name: "X" } }, { stateVersion: 5 });
  assert.equal(nodes["room-feed"].children.length, linesBefore,
    "a story type this page does not know is left out entirely");
  assert.ok(nodes["room-feed"].children.every((line) => !line.textContent.includes("unheard-of")),
    "and nothing of it leaks into the box");
});

test("each fresh pack announces itself in the story exactly once", async (t) => {
  const { nodes, serve, socket } = await lobbyOfThree(t);

  const phase = (round, pick) => serve(socket, "phase_changed", {
    phase: "picking", status: "picking", round, pick, packSize: 14, passDirection: "left",
    seats: [{ seatId: "seat-1", participantId: "p1", connected: true, hasQueued: false }]
  }, { stateVersion: 2 });
  phase(1, 1);
  phase(1, 2);
  phase(1, 1);
  const packLines = () => nodes["room-feed"].children
    .map((line) => line.textContent).filter((line) => line.startsWith("Pack"));
  assert.deepEqual(packLines(), ["Pack 1 is in hand."], "repeats and later picks add nothing");

  phase(2, 1);
  assert.deepEqual(packLines(), ["Pack 1 is in hand.", "Pack 2 is in hand."]);
});

test("leaving the room takes the story with it", async (t) => {
  const { nodes } = await lobbyOfThree(t);
  assert.equal(nodes["room-story"].hidden, false);

  nodes["room-leave"].onclick();
  assert.equal(nodes["room-story"].hidden, true);
  assert.equal(nodes["room-feed"].children.length, 0, "the next room starts its own story");
});

test("a reconnector's snapshot still knows which pack is in hand", async (t) => {
  const { nodes, serve, socket } = await lobbyOfThree(t);
  serve(socket, "snapshot", {
    phase: "picking", config: {}, passwordProtected: false,
    participants: [{ id: "p1", name: "Drafter 1", host: true, connected: true, seat: 0 }],
    feed: [{ at: 1, type: "start", name: "Drafter 1" }],
    self: "p1",
    draft: { round: 2, pick: 5, packSize: 10, passDirection: "right", seats: [] },
    deadlineAt: null
  }, { stateVersion: 9 });

  assert.deepEqual(nodes["room-feed"].children.map((line) => line.textContent),
    ["Drafter 1 started the draft.", "Pack 2 is in hand."],
    "the page re-derives the one line the server's story never carries");

  serve(socket, "phase_changed", {
    phase: "picking", status: "picking", round: 2, pick: 6, packSize: 9, passDirection: "right", seats: []
  }, { stateVersion: 10 });
  assert.equal(nodes["room-feed"].children.filter((line) => line.textContent.startsWith("Pack")).length, 1,
    "and the once-per-round guard is armed by the snapshot");
});

/** The table mid-draft as a spectator sees it: p3 holds no seat and watches. */
const spectatorPicking = async (t) => {
  const opened = await lobbyOfThree(t, { selfId: "p3", selfHost: false });
  opened.serve(opened.socket, "phase_changed", {
    phase: "picking", status: "picking", round: 1, pick: 3, packSize: 12, passDirection: "left",
    seats: [
      { seatId: "seat-1", participantId: "p1", connected: true, hasQueued: true },
      { seatId: "seat-2", participantId: "p2", connected: false, hasQueued: false },
      { seatId: "seat-3", participantId: null, connected: false, hasQueued: false }
    ]
  }, { stateVersion: 2 });
  return opened;
};

test("a spectator watches the table: seats, picks, and absences, never a card", async (t) => {
  const { nodes } = await spectatorPicking(t);

  assert.equal(nodes["pack-section"].hidden, false, "the table is on screen for the watcher");
  const [board] = nodes.pack.children;
  assert.equal(board.attributes["aria-label"], "Seats at the table");
  const rows = board.children.map((row) => row.textContent);
  assert.deepEqual(rows, ["Drafter 1picked", "Second Matepicking…away", "Empty seat"]);
  assert.ok(board.children.every((row) => row.onclick === undefined), "nothing on the board is a card to take");
  assert.match(nodes.status.textContent, /watching from the rail/);
  assert.equal(nodes["pool-count"].textContent, "none");
  assert.match(nodes.pool.textContent, /no pool of your own/);
});

test("the board follows the queue marks live", async (t) => {
  const { nodes, serve, socket } = await spectatorPicking(t);

  serve(socket, "queue_status_changed", { seatId: "seat-2", hasQueued: true }, { stateVersion: 3 });
  const [board] = nodes.pack.children;
  assert.equal(board.children[1].textContent, "Second Matepickedaway");
});

test("during the review the board keeps its seats but drops the pick marks", async (t) => {
  const { nodes, serve, socket } = await spectatorPicking(t);

  serve(socket, "phase_changed", {
    phase: "review", status: "review", round: 2, pick: 1, packSize: 14, passDirection: "right",
    seats: [
      { seatId: "seat-1", participantId: "p1", connected: true, hasQueued: false },
      { seatId: "seat-2", participantId: "p2", connected: true, hasQueued: false }
    ]
  }, { stateVersion: 3 });

  const [board] = nodes.pack.children;
  assert.deepEqual(board.children.map((row) => row.textContent), ["Drafter 1", "Second Mate"],
    "no one is picking during a review");
});

test("the host's seat screen fills bots on click and the seats show them by name", async (t) => {
  const { nodes, serve, socket } = await lobbyOfThree(t);
  serve(socket, "snapshot", {
    phase: "lobby", config: { timers: true, poolHidden: true, spectators: true, bots: true },
    passwordProtected: false,
    participants: [{ id: "p1", name: "Drafter 1", host: true, connected: true, seat: 0 }],
    feed: [], self: "p1"
  }, { stateVersion: 2 });
  assert.equal(nodes["lobby-bots"].hidden, false, "the action lives where the seats are assigned");

  nodes["lobby-bots"].onclick();
  const sent = socket.sent.filter((frame) => frame.type === "fill_bots").at(-1);
  assert.deepEqual(sent.payload, {}, "filling the seats is one action, not a config write");

  serve(socket, "participants_changed", {
    participants: [
      { id: "p1", name: "Drafter 1", host: true, connected: true, seat: 0 },
      { id: "b1", name: "Bot 1", host: false, connected: false, seat: 1, bot: true }
    ]
  }, { stateVersion: 3 });
  const seatRows = nodes["lobby-seats"].children.map((row) => row.textContent);
  assert.ok(seatRows[1].includes("🤖 Bot 1"), "the filled seat shows the bot by icon and name");
  assert.ok(!seatRows[1].includes("away"), "a bot is never away; it just never connects");
});

test("a guest's seat screen has no bots toggle", async (t) => {
  const { nodes } = await lobbyOfThree(t, { selfId: "p2", selfHost: false });
  assert.equal(nodes["lobby-bots"].hidden, true);
});

test("the board names a bot seat as a bot and marks its picks", async (t) => {
  const { nodes, serve, socket } = await spectatorPicking(t);
  serve(socket, "phase_changed", {
    phase: "picking", status: "picking", round: 1, pick: 4, packSize: 11, passDirection: "left",
    seats: [
      { seatId: "seat-1", participantId: "p1", connected: true, hasQueued: false },
      { seatId: "seat-2", participantId: null, bot: true, connected: true, hasQueued: true }
    ]
  }, { stateVersion: 3 });

  const [board] = nodes.pack.children;
  assert.deepEqual(board.children.map((row) => row.textContent),
    ["Drafter 1picking…", "🤖 Botpicked"],
    "a bot is named a bot, never an empty seat, and never away");
});

test("a face-up pool card marks out at a press and the heading counts what is usable", (t) => {
  const nodes = openBuiltClient(t);
  draftCards(nodes, 42);
  assert.equal(nodes["pool-count"].textContent, "42");

  const [first, second] = pooledCards(nodes.pool);
  first.onclick();
  assert.equal(first.className, "pool-card unusable", "half strength marks it out");
  assert.equal(first.attributes["aria-pressed"], "true");
  assert.equal(nodes["pool-count"].textContent, "41 of 42 usable");

  second.onkeydown({ key: "Enter", preventDefault: () => {} });
  assert.equal(nodes["pool-count"].textContent, "40 of 42 usable", "the keyboard makes the same mark");

  first.onclick();
  assert.equal(first.className, "pool-card", "a second press brings the card back");
  assert.equal(nodes["pool-count"].textContent, "41 of 42 usable");
});

test("marks survive regrouping but never a fresh deal", (t) => {
  const nodes = openBuiltClient(t);
  draftCards(nodes, 42);
  pooledCards(nodes.pool)[0].onclick();
  assert.equal(nodes["pool-count"].textContent, "41 of 42 usable");

  const regroup = nodes["pool-grouping"].children.find((control) => control.textContent === "Class");
  regroup.onclick();
  assert.equal(nodes["pool-count"].textContent, "41 of 42 usable",
    "regrouping re-renders but the mark is keyed to the copy, not the row");
  assert.equal(pooledCards(nodes.pool).filter((card) => card.className === "pool-card unusable").length, 1);

  nodes.restart.onclick();
  draftCards(nodes, 42);
  assert.equal(nodes["pool-count"].textContent, "42", "a fresh draft starts with every card usable");
});
