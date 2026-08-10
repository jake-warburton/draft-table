# Product and MVP specification

External citation IDs in this document resolve in the [research source register](research.md#source-register).

## Product statement

Draft Table is an unlisted-room browser tool for running a rules-faithful, server-authoritative Flesh and Blood booster draft without accounts, chat, or a built-in deckbuilder. It is a public repository and must remain practical to self-host permanently for $0 on the current Cloudflare free tier. Omens visible-pack probabilities use the captain-approved community recipe documented in [rules-and-collation.md](rules-and-collation.md#captain-approved-community-mvp-recipe); they are not represented as an official Legend Story Studios publication.

This document is the product contract, not an inventory of implemented behavior. See the [README](../README.md) for current implementation status.

## MVP outcomes

A successful MVP lets a host:

1. Create an unlisted Omens of the Third Age room with a browser-generated invitation password.
2. Arrange 1–8 human drafters and up to 16 total participants.
3. Run three Omens boosters per drafting seat using the official visible slot shape, the approved community recipe, official left/right/left passing and called-draft timing by default, provisional picks, pauses, and inter-pack reviews.
4. Allow spectators to join during the draft, switch player point of view, and inspect the chosen player's current pack and complete pool.
5. Finish with a pre-populated Fabrary import when the current public deep link still works, or a reliable copyable text-list fallback.

## Supported environment

- Primary: desktop browsers and tablets.
- Secondary: phones; core actions must work, but dense eight-seat and large-card-grid layouts may be less convenient.
- Browser target: current evergreen Safari, Chrome, Firefox, and Edge.
- Input target: pointer, touch, and keyboard. Draft cards and controls are reachable by Tab; Enter queues the focused card.
- Accessibility target: semantic HTML, useful screen-reader names and announcements, reduced-motion support, no colour-only state, and a high Lighthouse score.

## Room configuration

The permanent creator/host controls:

| Option | Contract |
|---|---|
| Room identity | The auto-assigned eight-character room code of letters and digits; rooms have no chosen names. |
| Fill empty seats with bots | A host action that immediately fills empty lobby positions, up to the participant cap, with named bot participants. The legacy `bots` configuration field remains accepted for compatibility but has no effect. |
| Set | Selector may be visible, but Omens of the Third Age is the only enabled MVP value. |
| Password | The shipped browser generates one eight-symbol Crockford-Base32 password from browser entropy for every room and sends it through the server's optional schema field. It appears in the lobby for the life of the page and is carried by the copied invite URL's fragment, never its query/path; the browser never stores it. |
| Timers | On by default, using the official judge schedule [FAB-2]. |
| Pool visibility | When hidden, drafters see prior picks only in the one-minute reviews; spectators always see their selected POV's pool. |
| Spectators | Host may disallow them. The host still occupies one of the 16 participant identities. |
| Seat randomization | Enabled by default immediately before start. The first manual host move/swap visibly disables pending auto-randomization. `Randomize now` atomically applies a server-owned shuffle and disables pending start-time randomization; `Randomize at start` explicitly re-enables it. |

Room limit is 16 simultaneous participant identities, of which at most eight are drafting seats. A host can be a drafter or spectator.

## Identity, invitation, and host rules

- No accounts. A temporary display name is generated and the join flow prompts for an override.
- A browser receives a high-entropy local identity credential. The same browser profile reclaims its identity and seat after reconnecting.
- A new browser is a new identity. During a draft it joins as a spectator, if allowed, and only the host can place it into a vacated draft seat.
- The room creator remains host permanently. There is no transfer, election, or recovery key.
- If the host disconnects, the draft process remains server-owned and host controls are unavailable until that identity reconnects.
- The copied invite link encodes the generated password in a URL fragment. The client reads it locally and authenticates over TLS; fragments are not sent in HTTP requests. The browser never stores the password: a returning drafter re-supplies it by reopening their invite link or typing it at the door's password prompt. Threat limits are in [the security and privacy boundaries](security-and-privacy.md#passwords-and-invitation-links).

## Seating contract

### Before start

- The host sees exactly eight numbered, draggable seat cards. Empty positions render as cutout placeholders.
- A separate row contains spectator cards.
- The host may move any participant to an empty seat, swap occupied human seats, or move a person between a seat and the spectator row. A bot can never enter the spectator row.
- A non-host player may move only themself: to an empty seat, onto a bot-held seat, or to the spectator row. They can never displace another human. A seated player swaps with a displaced bot so the pod remains whole; a spectator taking a bot's seat removes the bot instead of moving it to the rail.
- Every legal drag operation has a keyboard equivalent: a `Move` action offers exactly the actor's legal destinations and announces material move/swap results. Dropping someone where they already stand is a no-op.
- `Fill empty seats with bots` immediately creates named participants (`Bot 1`, `Bot 2`, and so on) in available seats, stopping at eight seats or the 16-participant cap. Bots queue instantly and draft greedily toward a legal, coherent deck: taking a class card commits them to that hero class; thereafter they prefer legal equipment for an empty armour slot, then their class, generic cards, and this set's classless Lightning talent, taking off-class cards only when forced. They fill each armour slot at most once unless a pack offers only already-filled slots. They never connect or enter the spectator row, but the host may move, swap, or remove each one; moving a spectator onto a bot's seat removes that bot.
- Starting requires 1–8 occupied seat positions and at least one human - a human-only table of one exists so a host can try the room out alone. The occupied human and bot participants become the initial circular draft ring; unused lobby positions are skipped and receive no packs. A bot retains its named participant identity on the draft board.
- Seat order randomizes just before pack generation only while `Randomize at start` remains enabled, and bots participate in that shuffle. The first manual move/swap disables it. `Randomize now` immediately shuffles and disables the pending start shuffle; `Randomize at start` explicitly re-enables it.

### After start

- The draft ring and its order are immutable.
- Disconnecting does not vacate a seat.
- The host may remove any non-host occupant, leaving that existing draft seat empty. The permanent host cannot be removed. The seat's pool, pack, and pack pipeline stay attached.
- Any transition that vacates a non-host drafter seat-including that drafter's explicit voluntary leave or host removal-atomically clears its provisional queued pick before a replacement inherits the seat or fallback resolution occurs.
- The host may move a spectator into a vacated draft seat. The participant inherits that seat's complete pool, current pack, and future packs, but never a queued pick. The replacement may queue from the inherited current pack; uniform random fallback applies if they do not.
- Empty or disconnected draft seats use the same deadline random fallback as any seat with no queued selection. This is timeout resolution, not a bot.
- The host cannot create a new drafting seat from one of the unused lobby positions after start.

## Draft experience

- Three packs are generated for every initial draft seat. The community recipe generates each 14-card visible layout; the engine wraps it in a conceptual 16-position booster with two opaque excluded rear markers, then removes those markers unseen before play [FAB-3][FAB-4][COMMUNITY-1]. It does not invent named rear-card probabilities.
- Visible packs begin with 14 cards and pass left, right, left [FAB-1][FAB-2].
- A player sees their current pack, their own queued selection, public queued/not-queued status for seats, and their pool only when the option permits.
- Clicking/tapping or pressing Enter on a card queues it provisionally. Selecting another replaces it. There is no explicit unqueue command.
- No other participant, including a spectator watching that POV, receives the selected card identity. They see only `has queued`.
- At a deadline, the server commits the queued card or uniformly selects a random remaining card if none is queued, regardless of connection state.
- The final single card in a pack is a real fourteenth pick. It passes normally and receives a five-second confirmation deadline in both timed and untimed rooms so the drafter can see and choose it.
- With timers on, when all readiness-eligible humans have queued and more than five seconds remain, the one server deadline is shortened once to five seconds from that moment and broadcast as an acceleration. Picks remain replaceable, and clients reduce the existing progress bar rather than presenting a new five-second timer.
- With timers off, only connected occupied human draft seats gate readiness. Except for the sole-card five-second pick, once all of them have queued-or a disconnect leaves the remaining connected humans all queued-the round commits immediately through the normal resolution path. Empty/disconnected seats do not block and receive uniform random fallback. If no human drafting seat is connected, the draft does not advance; when every participant is disconnected, this waiting state uses the 24-hour started-draft cleanup period rather than looping autonomously.
- Host pause freezes an existing pick/review deadline; a timer-off pick phase has no deadline to freeze. Queues may still be changed while paused. Resume reconstructs only an existing remaining duration and applies the timed five-second acceleration condition when appropriate.
- Reviews between packs 1–2 and 2–3 last one minute [FAB-2]. They occur even if pick timers are disabled.
- During picks, the live caption reads `Pack R · Pick P · X/Y picked`; during review it reads `Pack N review`. The caption remains visible in untimed rooms, while the countdown appears only when a deadline exists and trends continuously from white to red by elapsed percentage.

## Spectators

- May join/leave mid-draft when allowed, without changing the draft ring.
- Select a player POV live.
- Receive that seat's current pack and complete pool, even when pool hiding applies to the drafter.
- Never receive its queued card identity.
- Do not consume packs and cannot queue picks or use host controls unless the spectator is also the host.
- Mid-draft joining does not materially complicate the recommended one-room/one-Durable-Object architecture; its main effects are one WebSocket connection, one projected snapshot, and outgoing broadcasts. See [architecture.md](architecture.md#per-room-budget).

## Completion and abandonment

- A completed room remains available for one hour, then all room storage is deleted and sockets are closed.
- A lobby with every participant disconnected closes after 30 minutes. A paused started draft, or a timer-off started draft waiting with no connected drafter, closes after 24 hours only when every participant is disconnected. A successful reconnect resets the applicable grace period. Active timed drafts continue under their deadlines rather than using this abandonment rule.
- The pre-filled Fabrary import links use the current public deep link with repeated card identifiers, `format=Draft`, and a pool name stamped with the draft's padded local finish date and time, such as `Draft Table 2026-08-09 21:47`. They pre-populate an import form; they do not bypass Fabrary sign-in or hero selection [FABR-1][FABR-2].
- The always-available fallback is a selectable, copyable Fabrary-accepted text list carrying the same name.
- There is no internal deck construction, legality solver, or gameplay.

## Status feed

Visible to everyone and limited to material events: join, explicit leave, disconnect/reconnect, start, pause/resume, seat changes/removal/fill, intermission, and completion. It omits routine picks, queued card identities, and chat. Keep a bounded recent history rather than an audit/replay log.

## Non-goals

No accounts, no signal-reading or skill-playing bot opponents (empty seats may be filled by bots that greedily draft a legal single-class deck), no general chat, matchmaking, rankings, tournaments, replay system, anti-collusion guarantees, internal deckbuilder, game simulator, paid service, app-store/native mobile app, or multiple-set implementation. Strong secrecy against a determined user modifying their browser is deferred, but server authority and role-projected data are not.
