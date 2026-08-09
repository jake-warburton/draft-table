import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";

const app = new URL("../", import.meta.url);
const file = (name) => fileURLToPath(new URL(name, app));
const read = (name) => readFileSync(file(name), "utf8");

const clientSources = readdirSync(file("src"))
  .filter((name) => name.endsWith(".ts"))
  .map((name) => read(`src/${name}`));

const IMAGE_ORIGIN = "https://legendstory-production-s3-public.s3.amazonaws.com";
const FABRARY_ORIGIN = "https://fabrary.net";

// The captain removed the visible about/attribution copy (2026-08-09); the shell must still
// never claim invented material. Restore a visible attribution line before any public release -
// the fan-content posture in the product docs expects one.
test("the shell deals no invented material", () => {
  const html = read("index.html");
  assert.doesNotMatch(html, /invented fixtures|placeholder/i, "the shell no longer deals invented material");
});

test("the multiplayer shell removes page chrome above and below the cards", () => {
  const html = read("index.html");
  assert.doesNotMatch(html, /class="masthead"|id="about"|Around the table<|Time remaining/,
    "masthead, visible story heading, timer label, and footer stay out of the card surface");
  assert.match(html, /<p id="room-status"[^>]*hidden>/,
    "connection status starts hidden in the sidebar rather than taking space above the cards");
  assert.match(html, /<p id="room-controls"[^>]*hidden><a id="room-export" class="primary link-button"[^>]*hidden>Export to Fabrary<\/a><button id="room-leave"/,
    "the room exit lives in the sidebar, with the finished screen's primary export beside it");
  assert.match(read("styles.css"), /--accent:\s*#4ea1ff/,
    "the shared primary treatment keeps the requested blue accent");
});

test("the shell blocks every origin except the one official image host", () => {
  const html = read("index.html");
  const policy = /<meta http-equiv="Content-Security-Policy" content="([^"]+)">/.exec(html);
  assert.ok(policy !== null, "the shell must carry a content security policy");
  const directives = new Map(policy[1].split(";").map((part) => {
    const [name, ...values] = part.trim().split(/\s+/u);
    return [name, values.join(" ")];
  }));
  assert.equal(directives.get("default-src"), "'none'", "nothing loads unless it is named");
  assert.equal(directives.get("img-src"), IMAGE_ORIGIN, "images come from exactly one pinned origin");
  assert.equal(directives.get("connect-src"), "'self'", "a room speaks only to the page's own origin");
  assert.equal(directives.get("base-uri"), "'none'");
  assert.equal(directives.get("form-action"), "'none'");
});

test("the shell sends no referrer to the image host", () => {
  assert.match(read("index.html"), /<meta name="referrer" content="no-referrer">/);
});

test("the shell keeps labelled regions and one live status region", () => {
  const html = read("index.html");
  assert.match(html, /role="status" aria-live="polite"/);
  assert.match(html, /aria-label="Cards in the current pack"/);
  assert.match(html, /aria-label="Cards you have drafted"/);
  assert.match(html, /aria-labelledby="pack-title"/);
  assert.match(html, /aria-labelledby="pool-title"/);
  for (const id of ["pack", "status", "pool", "pool-grouping", "pool-count", "round", "pick", "restart", "drafting-heading", "review-heading", "review-pack", "continue", "export", "export-link", "export-list", "export-copy", "export-status",
    "rooms", "room-status", "room-forms", "create-form", "create-name", "create-timers", "create-pool-hidden", "create-spectators", "create-room", "join-form", "join-code", "join-name", "join-password", "join-room",
    "room-lobby", "room-code", "room-password", "room-share", "lobby-seats", "lobby-spectators", "lobby-bots", "lobby-randomize", "lobby-start", "room-leave", "room-deadline", "deadline-label", "deadline-bar", "deadline-seconds", "solo-table", "pack-section", "pool-section", "room-controls", "room-export", "play-again", "card-preview"]) {
    assert.match(html, new RegExp(`id="${id}"`), id);
  }
  assert.match(html, /<span id="review-heading" hidden>Pack <span id="review-pack">1<\/span> review<\/span>/,
    "the review phase is a real heading, as the accessibility notes require");
});

// The captain trimmed the export's explanatory copy (2026-08-09): the button, the list, and
// the copy control speak for themselves. The DT-7 honesty posture lives on in src/fabrary.ts
// and its own tests: no network, no promise to sign in or pick a hero.
test("the Fabrary hand-off is only its actions, and its links leave politely", () => {
  const html = read("index.html");
  assert.match(html, /<section id="export"[^>]*hidden>/, "nothing to export until the draft finishes");
  assert.doesNotMatch(html, /sign in and choose a hero|never sees your Fabrary account|If that opens empty/i,
    "the explanatory paragraphs stay gone");
  assert.match(html, /<section id="export" aria-label=/, "the trimmed section keeps an accessible name");
  for (const link of html.matchAll(/<a [^>]*href="https:\/\/fabrary\.net[^"]*"[^>]*>/gu)) {
    assert.match(link[0], /rel="noopener noreferrer"/, link[0]);
    assert.match(link[0], /target="_blank"/, link[0]);
  }
});

test("the export never opens a connection of its own", () => {
  const source = read("src/fabrary.ts");
  assert.doesNotMatch(source, /fetch\(|XMLHttpRequest|WebSocket|graphql/i, "no private Fabrary endpoint is called");
  assert.match(source, /DT-7/, "the decision that governs this is named where it is implemented");
});

test("the stylesheet keeps visible focus, reduced motion, and a phone layout", () => {
  const css = read("styles.css");
  assert.match(css, /:focus-visible/);
  assert.match(css, /section\s*{\s*padding:\s*1rem/);
  assert.match(css, /prefers-reduced-motion:\s*reduce/);
  assert.match(css, /scroll-behavior:\s*auto\s*!important/);
  assert.match(css, /@media \(max-width:\s*42rem\)[\s\S]*main\s*{\s*padding:\s*1rem/);
  assert.match(css, /@media \(max-width:\s*42rem\)[\s\S]*\.card\s*{\s*min-height:\s*4rem/);
});

test("the stylesheet deals the pack five to a row and stacks the pool into piles", () => {
  const css = read("styles.css");
  assert.match(css, /\.cards\s*{[^}]*grid-template-columns:\s*repeat\(5,\s*minmax\(0,\s*1fr\)\)/,
    "a fresh fourteen-card pack reads as rows of five that shrink with the window, never past it");
  assert.match(css, /\.card\s*{[^}]*min-width:\s*0/,
    "intrinsic card art cannot establish a minimum wider than its grid track");
  for (const selector of ["#lobby-seats", ".table-board"]) {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
    assert.match(css, new RegExp(`${escaped}\\s*\\{[^}]*grid-template-columns:\\s*repeat\\(4,\\s*minmax\\(0,\\s*1fr\\)\\)`),
      `${selector} uses zero-minimum seat tracks`);
  }
  assert.match(css, /\.pool-card:not\(:last-child\)\s*{[^}]*aspect-ratio:\s*3760\s*\/\s*526/,
    "every covered card is a clipped strip exactly a tenth of a card tall");
  assert.match(css, /\.pool-card:not\(:last-child\)\s*{[^}]*overflow:\s*hidden/,
    "the strip clips its own card rather than leaning on negative margins");
  assert.doesNotMatch(css, /margin-top:\s*-/,
    "no negative margin height tricks; Safari resolves their percentage basis differently");
  assert.match(css, /\.pool-card\s*{[^}]*aspect-ratio:\s*376\s*\/\s*526/,
    "a card whose art never arrives keeps its place in the pile");
  assert.match(css, /\.pool-card img\[hidden\]\s*\+\s*\.card-name\s*{[^}]*position:\s*static/,
    "the text name returns when the art fails");
});

test("scripted networking lives only in the reviewed room modules, which name no origin", () => {
  const networking = ["protocol.ts", "room-client.ts", "room-page.ts"];
  const others = readdirSync(file("src"))
    .filter((name) => name.endsWith(".ts") && !networking.includes(name));
  for (const name of others) {
    assert.doesNotMatch(read(`src/${name}`), /fetch\(|XMLHttpRequest|WebSocket/, name);
  }
  for (const name of networking) {
    assert.doesNotMatch(read(`src/${name}`), /https?:\/\//u, `${name} speaks only to its own origin`);
  }
});

test("the client hard-codes no card material and no origin beyond the two known ones", () => {
  const surfaces = [read("index.html"), read("styles.css"), ...clientSources].join("\n");
  const origins = new Set([...surfaces.matchAll(/https?:\/\/[^\s"');/]+/gu)].map((match) => match[0]));
  assert.deepEqual([...origins].sort(), [FABRARY_ORIGIN, IMAGE_ORIGIN].sort(),
    "card art and the Fabrary hand-off are the only origins the client names");
});

test("images degrade to text rather than leaving a card unreadable", () => {
  const source = read("src/table-render.ts");
  assert.match(source, /onerror/, "a card whose image fails must not stay blank");
  assert.match(source, /loading", "lazy"|loading="lazy"/);
  assert.match(source, /referrerpolicy/i);
  assert.match(source, /alt", ""|alt=""/, "the visible name is the accessible name, so art is decorative");
});

test("readable client source stays separate from the built artifact", () => {
  assert.ok(clientSources.length >= 3, "the client is split into readable modules");
  assert.match(read("src/main.ts"), /const render = /);
  assert.match(read("src/table.ts"), /export const chooseCard = /);
  assert.match(read("src/cards.ts"), /export const buildPack = /);
  assert.doesNotMatch(read("src/cards.ts"), /PLACEHOLDER/, "the invented catalogue is gone");
  assert.match(read("index.html"), /<!--app-->/, "the build inlines the client at this placeholder");
});
