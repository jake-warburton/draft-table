import assert from "node:assert/strict";
import test from "node:test";

import {
  COMPLETED_ROOM_TTL_MS,
  CONFIRMATION_SECONDS,
  MAX_PARTICIPANTS,
  PICK_SECONDS,
  REVIEW_SECONDS,
  RoomObject
} from "../src/room.ts";
import { OMENS_SET_SNAPSHOT, PACK_SIZE } from "../src/packs.ts";

const CODE = "A1B2C3D4";
const CREATED_AT = 1_700_000_000_000;

const makeStorage = () => {
  const map = new Map();
  const alarms = [];
  return {
    map,
    alarms,
    get: async (key) => map.get(key),
    put: async (key, value) => { map.set(key, value); },
    deleteAll: async () => { map.clear(); },
    setAlarm: async (timeMs) => { alarms.push(timeMs); }
  };
};

const makeSocket = () => ({
  sent: [],
  closed: null,
  attachment: null,
  send(data) { this.sent.push(JSON.parse(data)); },
  close(code, reason) { this.closed = { code, reason }; },
  serializeAttachment(value) { this.attachment = value; },
  deserializeAttachment() { return this.attachment; }
});

const makeTools = (start) => {
  const state = { now: start, draws: 0 };
  return {
    state,
    tools: {
      now: () => state.now,
      randomBytes: (byteCount) => {
        state.draws += 1;
        return Uint8Array.from(
          { length: byteCount },
          (unused, index) => (start + state.draws * 37 + index * 11) % 256
        );
      },
      openSocketPair: () => {
        const server = makeSocket();
        return { client: { marker: server }, server };
      },
      upgradeResponse: () => new Response(null, { status: 200, headers: { "x-test-upgrade": "accepted" } })
    }
  };
};

const makeRoom = (start = CREATED_AT, env = undefined) => {
  const storage = makeStorage();
  const { state: clock, tools } = makeTools(start);
  const sockets = [];
  let gate = Promise.resolve();
  const state = {
    storage,
    acceptWebSocket: (socket) => { sockets.push(socket); },
    getWebSockets: () => sockets.filter((socket) => socket.closed === null),
    blockConcurrencyWhile: (callback) => {
      const run = gate.then(() => callback());
      gate = run.then(() => undefined, () => undefined);
      return run;
    }
  };
  const room = new RoomObject(state, env, tools);
  return { room, storage, clock, sockets };
};

const initialize = (room, body) =>
  room.fetch(new Request(`https://rooms.invalid/rooms/${CODE}/initialize`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body)
  }));

const connect = async (context) => {
  const response = await context.room.fetch(new Request(`https://draft.example/api/rooms/${CODE}/socket`, {
    headers: { upgrade: "websocket" }
  }));
  return { response, socket: context.sockets.at(-1) };
};

let commandCounter = 0;
const envelope = (type, payload = {}) => JSON.stringify({
  protocolVersion: 1,
  commandId: `cmd-${(commandCounter += 1)}`,
  type,
  payload
});

const frames = (socket, type) => socket.sent.filter((frame) => frame.type === type);
const lastError = (socket) => frames(socket, "error").at(-1);

/** A lobby with a bound host and one guest, both seated, ready to start. These tests pin the
 * pure human mechanics, so the table stays botless unless a test says otherwise. */
const openLobby = async (config = {}) => {
  const context = makeRoom();
  const created = await (await initialize(context.room, { bots: false, ...config })).json();
  const { socket: host } = await connect(context);
  await context.room.webSocketMessage(host, envelope("hello", { hostClaim: created.hostClaim }));
  const { socket: guest } = await connect(context);
  await context.room.webSocketMessage(guest, envelope("hello", {}));
  return {
    ...context,
    created,
    host,
    guest,
    hostId: frames(host, "hello_ack")[0].payload.self.id,
    guestId: frames(guest, "hello_ack")[0].payload.self.id
  };
};

const startDraft = async (lobby) => {
  const version = lobby.storage.map.get("room").stateVersion;
  await lobby.room.webSocketMessage(lobby.host, envelope("start_draft", { expectedStateVersion: version }));
};

const privateViews = (socket) => frames(socket, "private_pack_pool");

test("starting the draft needs the host, the current room, and a real table", async () => {
  const lobby = await openLobby();
  const version = lobby.storage.map.get("room").stateVersion;

  await lobby.room.webSocketMessage(lobby.guest, envelope("start_draft", { expectedStateVersion: version }));
  assert.equal(lastError(lobby.guest).payload.code, "forbidden");

  await lobby.room.webSocketMessage(lobby.host, envelope("start_draft", { expectedStateVersion: version - 1 }));
  assert.equal(lastError(lobby.host).payload.code, "stale_state", "the host starts the room they are looking at");

  assert.equal(lobby.storage.map.get("room").phase, "lobby", "nothing started");
});

test("one seated drafter is a legal table of one", async () => {
  const context = makeRoom();
  const created = await (await initialize(context.room, { bots: false })).json();
  const { socket: host } = await connect(context);
  await context.room.webSocketMessage(host, envelope("hello", { hostClaim: created.hostClaim }));
  const version = context.storage.map.get("room").stateVersion;

  await context.room.webSocketMessage(host, envelope("start_draft", { expectedStateVersion: version }));
  assert.equal(context.storage.map.get("room").phase, "picking",
    "trying the room out alone is exactly what a table of one is for");
  assert.equal(context.storage.map.get("room").draft.seats.length, 1);
});

test("the start transaction deals the whole draft before anyone hears it began", async () => {
  const lobby = await openLobby();
  await startDraft(lobby);

  const snapshot = lobby.storage.map.get("room");
  assert.equal(snapshot.phase, "picking");
  assert.equal(snapshot.config.randomizeSeatsAtStart, false, "the pending shuffle is spent by starting");
  assert.equal(snapshot.feed.at(-1).type, "start");
  assert.equal(snapshot.deadlineAt, CREATED_AT + PICK_SECONDS[PACK_SIZE] * 1000);
  assert.equal(lobby.storage.alarms.at(-1), snapshot.deadlineAt, "the first pick's deadline is booked");

  const draft = snapshot.draft;
  assert.equal(draft.seats.length, 2);
  assert.deepEqual(draft.seats.map((seat) => seat.occupantId).sort(), [lobby.guestId, lobby.hostId].sort());
  assert.equal(draft.packsInFlight.length, 2);
  assert.ok(draft.packsInFlight.every((pack) => pack.cards.length === PACK_SIZE));
  assert.ok(draft.packsInFlight.every((pack) => pack.cards.every((card) => /^OMN\d+$/u.test(card.cardId))),
    "every dealt card is a real snapshot identity");
  assert.equal(draft.unopenedRounds.length, 2, "rounds two and three wait unopened");

  const [phase] = frames(lobby.guest, "phase_changed");
  assert.equal(phase.payload.phase, "picking");
  assert.equal(phase.payload.packSize, PACK_SIZE);
  assert.ok(phase.payload.seats.every((seat) => seat.hasQueued === false));
  const [deadline] = frames(lobby.guest, "deadline_changed");
  assert.equal(deadline.payload.deadlineAt, snapshot.deadlineAt);

  const [hostView] = privateViews(lobby.host);
  const [guestView] = privateViews(lobby.guest);
  assert.equal(hostView.payload.pack.cards.length, PACK_SIZE);
  assert.equal(guestView.payload.pack.cards.length, PACK_SIZE);
  assert.equal(guestView.payload.pool, null, "the default pool option is face down while picking");
  assert.equal(guestView.payload.queued, null);
  assert.notEqual(hostView.payload.seatId, guestView.payload.seatId);
});

test("a second start has no lobby to start", async () => {
  const lobby = await openLobby();
  await startDraft(lobby);
  await lobby.room.webSocketMessage(lobby.host, envelope("start_draft", {
    expectedStateVersion: lobby.storage.map.get("room").stateVersion
  }));
  assert.equal(lastError(lobby.host).payload.code, "wrong_phase");
});

test("with the shuffle disarmed, the ring is exactly the lobby order", async () => {
  const lobby = await openLobby();
  await lobby.room.webSocketMessage(lobby.host, envelope("set_seat_randomization", {
    mode: "randomize_at_start", enabled: false
  }));
  await startDraft(lobby);

  const draft = lobby.storage.map.get("room").draft;
  assert.deepEqual(draft.seats.map((seat) => seat.occupantId), [lobby.hostId, lobby.guestId],
    "seat zero leads the ring, exactly as arranged");
});

test("queueing a pick answers the drafter and tells the table only that they queued", async () => {
  const lobby = await openLobby();
  await startDraft(lobby);
  const view = privateViews(lobby.guest)[0].payload;
  const chosen = view.pack.cards[3].instanceId;

  await lobby.room.webSocketMessage(lobby.guest, envelope("queue_pick", {
    round: 1, pick: 1, cardInstanceId: chosen
  }));

  assert.equal(frames(lobby.guest, "ack").at(-1).payload.queued, chosen);
  const snapshot = lobby.storage.map.get("room");
  assert.equal(snapshot.draft.provisionalPicks.length, 1);
  assert.equal(snapshot.draft.provisionalPicks[0].cardInstanceId, chosen);
  const status = frames(lobby.host, "queue_status_changed").at(-1);
  assert.equal(status.payload.seatId, view.seatId);
  assert.equal(status.payload.hasQueued, true);
  assert.ok(!JSON.stringify(frames(lobby.host, "queue_status_changed")).includes(chosen),
    "the queued identity is the drafter's own business");
});

test("a replacement pick replaces; a foreign or stale pick does not land", async () => {
  const lobby = await openLobby();
  await startDraft(lobby);
  const view = privateViews(lobby.guest)[0].payload;

  await lobby.room.webSocketMessage(lobby.guest, envelope("queue_pick", {
    round: 1, pick: 1, cardInstanceId: view.pack.cards[0].instanceId
  }));
  await lobby.room.webSocketMessage(lobby.guest, envelope("queue_pick", {
    round: 1, pick: 1, cardInstanceId: view.pack.cards[1].instanceId
  }));
  const picks = lobby.storage.map.get("room").draft.provisionalPicks;
  assert.equal(picks.length, 1, "one seat, one queue");
  assert.equal(picks[0].cardInstanceId, view.pack.cards[1].instanceId);

  await lobby.room.webSocketMessage(lobby.guest, envelope("queue_pick", {
    round: 1, pick: 1, cardInstanceId: "not-a-card-here"
  }));
  assert.equal(lastError(lobby.guest).payload.code, "invalid_target");

  await lobby.room.webSocketMessage(lobby.guest, envelope("queue_pick", {
    round: 1, pick: 7, cardInstanceId: view.pack.cards[2].instanceId
  }));
  assert.equal(lastError(lobby.guest).payload.code, "stale_state");
});

test("when every connected drafter has queued, the pick closes in five seconds, once", async () => {
  const lobby = await openLobby();
  await startDraft(lobby);
  const before = lobby.storage.map.get("room").deadlineAt;
  const hostView = privateViews(lobby.host)[0].payload;
  const guestView = privateViews(lobby.guest)[0].payload;

  await lobby.room.webSocketMessage(lobby.host, envelope("queue_pick", {
    round: 1, pick: 1, cardInstanceId: hostView.pack.cards[0].instanceId
  }));
  assert.equal(lobby.storage.map.get("room").deadlineAt, before, "one queue is not everyone");

  await lobby.room.webSocketMessage(lobby.guest, envelope("queue_pick", {
    round: 1, pick: 1, cardInstanceId: guestView.pack.cards[0].instanceId
  }));
  const accelerated = lobby.storage.map.get("room");
  assert.equal(accelerated.deadlineAt, CREATED_AT + CONFIRMATION_SECONDS * 1000);
  assert.equal(accelerated.deadlineAccelerated, true);
  assert.equal(lobby.storage.alarms.at(-1), accelerated.deadlineAt);

  lobby.clock.now += 1000;
  await lobby.room.webSocketMessage(lobby.guest, envelope("queue_pick", {
    round: 1, pick: 1, cardInstanceId: guestView.pack.cards[1].instanceId
  }));
  assert.equal(lobby.storage.map.get("room").deadlineAt, accelerated.deadlineAt,
    "a replacement never extends the confirmation, even a second later");
});

test("the deadline commits the queued and draws for the silent", async () => {
  const lobby = await openLobby();
  await startDraft(lobby);
  const guestView = privateViews(lobby.guest)[0].payload;
  const chosen = guestView.pack.cards[5].instanceId;
  await lobby.room.webSocketMessage(lobby.guest, envelope("queue_pick", {
    round: 1, pick: 1, cardInstanceId: chosen
  }));

  lobby.clock.now = lobby.storage.map.get("room").deadlineAt;
  await lobby.room.alarm();

  const snapshot = lobby.storage.map.get("room");
  assert.equal(snapshot.draft.pick, 2);
  assert.ok(snapshot.draft.pickedPools.every((pool) => pool.cards.length === 1),
    "the silent seat drew its fate too");
  const guestPool = snapshot.draft.pickedPools.find((pool) =>
    snapshot.draft.seats.find((seat) => seat.id === pool.seatId).occupantId === lobby.guestId);
  assert.equal(guestPool.cards[0].instanceId, chosen, "the queued card is the committed card");
  assert.equal(snapshot.deadlineAt, lobby.clock.now + PICK_SECONDS[PACK_SIZE - 1] * 1000);
  assert.equal(snapshot.deadlineAccelerated, false);

  const phase = frames(lobby.guest, "phase_changed").at(-1);
  assert.equal(phase.payload.pick, 2);
  assert.equal(phase.payload.packSize, PACK_SIZE - 1);
  assert.ok(phase.payload.seats.every((seat) => seat.hasQueued === false));
  const fresh = privateViews(lobby.guest).at(-1).payload;
  assert.equal(fresh.pack.cards.length, PACK_SIZE - 1, "the passed pack arrives");
});

test("packs pass: the card you see next pick came from your neighbour", async () => {
  const lobby = await openLobby();
  await startDraft(lobby);
  const hostPackId = privateViews(lobby.host)[0].payload.pack.id;

  lobby.clock.now = lobby.storage.map.get("room").deadlineAt;
  await lobby.room.alarm();

  const guestNext = privateViews(lobby.guest).at(-1).payload;
  assert.equal(guestNext.pack.id, hostPackId, "round one passes left");
});

test("before any commit, a drafter has never seen a card of the other pack", async () => {
  const lobby = await openLobby();
  await startDraft(lobby);
  const hostInstances = privateViews(lobby.host)[0].payload.pack.cards.map((card) => card.instanceId);
  const guestFrames = JSON.stringify(lobby.guest.sent);
  assert.ok(hostInstances.every((instance) => !guestFrames.includes(instance)),
    "the other seat's pack is invisible until it is passed");
  assert.ok(!guestFrames.includes("digest"));
  assert.ok(!guestFrames.includes("salt"));
});

test("a whole draft runs to completion on deadlines alone and then the room expires", async () => {
  const lobby = await openLobby();
  await startDraft(lobby);

  let guard = 0;
  for (;;) {
    const snapshot = lobby.storage.map.get("room");
    if (snapshot.phase === "complete") break;
    assert.ok(guard < 60, "the draft must complete");
    guard += 1;
    lobby.clock.now = snapshot.deadlineAt;
    await lobby.room.alarm();
  }

  const finished = lobby.storage.map.get("room");
  assert.ok(finished.draft.pickedPools.every((pool) => pool.cards.length === 3 * PACK_SIZE),
    "two drafters, three packs each, every card accounted for");
  assert.equal(finished.feed.at(-1).type, "completion");
  assert.equal(finished.deadlineAt, lobby.clock.now + COMPLETED_ROOM_TTL_MS);

  const reviews = frames(lobby.guest, "phase_changed")
    .filter((frame) => frame.payload.phase === "review");
  assert.equal(reviews.length, 2, "one review after pack one, one after pack two");

  const finalView = privateViews(lobby.guest).at(-1).payload;
  assert.equal(finalView.pool.length, 3 * PACK_SIZE, "the finished pile is face up");

  lobby.clock.now = finished.deadlineAt;
  await lobby.room.alarm();
  assert.equal(lobby.storage.map.size, 0, "the finished room expires whole");
  await lobby.room.alarm();
  assert.equal(lobby.storage.map.size, 0);
});

test("the review pauses the table for a minute and shows the pile face up", async () => {
  const lobby = await openLobby();
  await startDraft(lobby);

  for (let commit = 0; commit < PACK_SIZE; commit += 1) {
    lobby.clock.now = lobby.storage.map.get("room").deadlineAt;
    await lobby.room.alarm();
  }

  const review = lobby.storage.map.get("room");
  assert.equal(review.phase, "review");
  assert.equal(review.draft.round, 2, "the draft itself has already advanced");
  assert.equal(review.deadlineAt, lobby.clock.now + REVIEW_SECONDS * 1000);
  const reviewView = privateViews(lobby.guest).at(-1).payload;
  assert.equal(reviewView.pool.length, PACK_SIZE, "the pile turns face up for the review");

  lobby.clock.now = review.deadlineAt;
  await lobby.room.alarm();
  const resumed = lobby.storage.map.get("room");
  assert.equal(resumed.phase, "picking");
  assert.equal(resumed.deadlineAt, lobby.clock.now + PICK_SECONDS[PACK_SIZE] * 1000);
  const nextView = privateViews(lobby.guest).at(-1).payload;
  assert.equal(nextView.pack.cards.length, PACK_SIZE, "pack two is dealt fresh");
  assert.equal(nextView.pool, null, "and the pile is face down again");
});

test("the forced last card is a real five-second pick on the table, not a silent bank", async () => {
  const lobby = await openLobby();
  await startDraft(lobby);
  // Burn thirteen judge deadlines; the fourteenth card of every pack remains in flight.
  for (let commit = 0; commit < PACK_SIZE - 1; commit += 1) {
    lobby.clock.now = lobby.storage.map.get("room").deadlineAt;
    await lobby.room.alarm();
  }

  const window = lobby.storage.map.get("room");
  assert.equal(window.phase, "picking", "the round is not over: the last card is on the table");
  assert.equal(window.draft.pick, PACK_SIZE);
  assert.equal(window.deadlineAt, lobby.clock.now + CONFIRMATION_SECONDS * 1000,
    "the forced pick gets the five-second window, not a judge clock");
  const view = privateViews(lobby.host).at(-1).payload;
  assert.equal(view.pack.cards.length, 1, "one card, visibly there to click");

  // Clicking it queues like any other pick, and the window is never extended by it.
  await lobby.room.webSocketMessage(lobby.host, envelope("queue_pick", {
    round: 1, pick: PACK_SIZE, cardInstanceId: view.pack.cards[0].instanceId
  }));
  assert.equal(lobby.storage.map.get("room").deadlineAt, window.deadlineAt);

  lobby.clock.now = window.deadlineAt;
  await lobby.room.alarm();
  const after = lobby.storage.map.get("room");
  assert.equal(after.phase, "review", "the window closes the pack whether or not anyone clicked");
  assert.ok(after.draft.pickedPools.every((pool) => pool.cards.length === PACK_SIZE),
    "every card of the pack, the forced one included, reached a pool");
});

test("with timers off, the forced last card still gets its visible window", async () => {
  const lobby = await openLobby({ timers: false });
  await startDraft(lobby);
  // Both drafters queue through the first thirteen picks; each pick commits instantly.
  for (let pick = 1; pick < PACK_SIZE; pick += 1) {
    for (const socket of [lobby.host, lobby.guest]) {
      const view = privateViews(socket).at(-1).payload;
      await lobby.room.webSocketMessage(socket, envelope("queue_pick", {
        round: 1, pick, cardInstanceId: view.pack.cards[0].instanceId
      }));
    }
  }

  const window = lobby.storage.map.get("room");
  assert.equal(window.draft.pick, PACK_SIZE);
  assert.equal(window.deadlineAt, lobby.clock.now + CONFIRMATION_SECONDS * 1000,
    "the one exception to a clockless room: the forced pick's visible window");

  // Every connected human clicks, but readiness cannot bypass the forced pick's full window.
  for (const socket of [lobby.host, lobby.guest]) {
    const view = privateViews(socket).at(-1).payload;
    await lobby.room.webSocketMessage(socket, envelope("queue_pick", {
      round: 1, pick: PACK_SIZE, cardInstanceId: view.pack.cards[0].instanceId
    }));
  }
  const queued = lobby.storage.map.get("room");
  assert.equal(queued.phase, "picking", "all queued does not commit the forced pick early");
  assert.equal(queued.draft.pick, PACK_SIZE);
  assert.equal(queued.draft.provisionalPicks.length, 2);
  assert.equal(queued.deadlineAt, window.deadlineAt, "queueing does not move the forced deadline");

  lobby.clock.now = window.deadlineAt;
  await lobby.room.alarm();
  assert.equal(lobby.storage.map.get("room").phase, "review",
    "the recorded deadline alone commits the forced pick");
});

test("with timers off, the last pick needed commits the round there and then", async () => {
  const lobby = await openLobby({ timers: false });
  await startDraft(lobby);
  assert.equal(lobby.storage.map.get("room").deadlineAt, null, "no clock while anyone is thinking");

  const hostView = privateViews(lobby.host)[0].payload;
  const guestView = privateViews(lobby.guest)[0].payload;
  await lobby.room.webSocketMessage(lobby.host, envelope("queue_pick", {
    round: 1, pick: 1, cardInstanceId: hostView.pack.cards[0].instanceId
  }));
  const waiting = lobby.storage.map.get("room");
  assert.equal(waiting.deadlineAt, null, "one drafter still thinking, so nothing commits");
  assert.equal(waiting.draft.pick, 1);

  await lobby.room.webSocketMessage(lobby.guest, envelope("queue_pick", {
    round: 1, pick: 1, cardInstanceId: guestView.pack.cards[0].instanceId
  }));
  const next = lobby.storage.map.get("room");
  assert.equal(next.draft.pick, 2, "the last queue commits the pick immediately");
  assert.equal(next.deadlineAt, null, "and the next pick waits without a clock");
  const committed = privateViews(lobby.guest).at(-1).payload;
  assert.equal(committed.pack.cards.length, PACK_SIZE - 1, "the passed pack is one card lighter");
});

test("a disconnect shrinks the table's patience to the ones still here", async () => {
  const lobby = await openLobby();
  await startDraft(lobby);
  const hostView = privateViews(lobby.host)[0].payload;
  await lobby.room.webSocketMessage(lobby.host, envelope("queue_pick", {
    round: 1, pick: 1, cardInstanceId: hostView.pack.cards[0].instanceId
  }));

  lobby.guest.closed = { code: 1001, reason: "gone" };
  await lobby.room.webSocketClose(lobby.guest);

  const snapshot = lobby.storage.map.get("room");
  assert.equal(snapshot.deadlineAt, CREATED_AT + CONFIRMATION_SECONDS * 1000,
    "everyone still here has queued, so the pick closes");
  const changed = frames(lobby.host, "deadline_changed").at(-1);
  assert.deepEqual(changed.payload, {
    phase: "picking", deadlineAt: snapshot.deadlineAt, accelerated: true
  }, "a disconnect that completes readiness announces the same accelerated server clock");
  const seat = snapshot.draft.seats.find((entry) => entry.occupantId === lobby.guestId);
  assert.equal(seat.connected, false, "the seat notes the absence and is never vacated");
});

test("with timers off, a disconnect that completes readiness commits immediately", async () => {
  const lobby = await openLobby({ timers: false });
  await startDraft(lobby);
  const hostView = privateViews(lobby.host)[0].payload;
  await lobby.room.webSocketMessage(lobby.host, envelope("queue_pick", {
    round: 1, pick: 1, cardInstanceId: hostView.pack.cards[0].instanceId
  }));
  assert.equal(lobby.storage.map.get("room").draft.pick, 1, "the connected guest is still needed");

  lobby.guest.closed = { code: 1001, reason: "gone" };
  await lobby.room.webSocketClose(lobby.guest);
  const advanced = lobby.storage.map.get("room");
  assert.equal(advanced.draft.pick, 2, "shrinking readiness commits through the same resolve path");
  assert.equal(advanced.deadlineAt, null, "no hidden confirmation clock was introduced");
});

test("a drafter reconnecting mid-draft gets the draft back, not a lobby", async () => {
  const lobby = await openLobby();
  await startDraft(lobby);
  const credential = frames(lobby.guest, "hello_ack")[0].payload.credential;
  lobby.guest.closed = { code: 1001, reason: "gone" };
  await lobby.room.webSocketClose(lobby.guest);

  const bookedBefore = lobby.storage.alarms.at(-1);
  const { socket: back } = await connect(lobby);
  await lobby.room.webSocketMessage(back, envelope("hello", { credential }));
  assert.equal(lobby.storage.alarms.at(-1), bookedBefore,
    "a reconnect never overwrites the draft's own deadline");

  const snapshot = frames(back, "snapshot")[0];
  assert.equal(snapshot.payload.phase, "picking");
  assert.equal(snapshot.payload.draft.packSize, PACK_SIZE);
  const view = privateViews(back)[0].payload;
  assert.equal(view.pack.cards.length, PACK_SIZE, "their pack is waiting where they left it");
  const seat = lobby.storage.map.get("room").draft.seats.find((entry) => entry.occupantId === lobby.guestId);
  assert.equal(seat.connected, true);
});

test("an untimed reconnect commits when the returning queued drafter is the readiness set", async () => {
  const lobby = await openLobby({ timers: false });
  await startDraft(lobby);
  const credential = frames(lobby.host, "hello_ack")[0].payload.credential;
  const hostView = privateViews(lobby.host)[0].payload;
  await lobby.room.webSocketMessage(lobby.host, envelope("queue_pick", {
    round: 1, pick: 1, cardInstanceId: hostView.pack.cards[0].instanceId
  }));

  lobby.host.closed = { code: 1001, reason: "gone" };
  await lobby.room.webSocketClose(lobby.host);
  lobby.guest.closed = { code: 1001, reason: "gone" };
  await lobby.room.webSocketClose(lobby.guest);
  assert.equal(lobby.storage.map.get("room").draft.pick, 1, "nobody connected cannot confirm");

  const { socket: back } = await connect(lobby);
  await lobby.room.webSocketMessage(back, envelope("hello", { credential }));
  const advanced = lobby.storage.map.get("room");
  assert.equal(advanced.draft.pick, 2, "the returning queued drafter commits the waiting pick");
  assert.equal(advanced.deadlineAt, null, "reconnect does not invent an untimed deadline");
  assert.equal(frames(back, "snapshot")[0].payload.draft.pick, 2,
    "the reconnect response already contains the committed pick");
  assert.equal(privateViews(back).at(-1).payload.pack.cards.length, PACK_SIZE - 1);
});

test("a timed reconnect accelerates when the returning queued drafter is the readiness set", async () => {
  const lobby = await openLobby();
  await startDraft(lobby);
  const credential = frames(lobby.host, "hello_ack")[0].payload.credential;
  const hostView = privateViews(lobby.host)[0].payload;
  await lobby.room.webSocketMessage(lobby.host, envelope("queue_pick", {
    round: 1, pick: 1, cardInstanceId: hostView.pack.cards[0].instanceId
  }));

  lobby.host.closed = { code: 1001, reason: "gone" };
  await lobby.room.webSocketClose(lobby.host);
  lobby.guest.closed = { code: 1001, reason: "gone" };
  await lobby.room.webSocketClose(lobby.guest);
  const originalDeadline = lobby.storage.map.get("room").deadlineAt;

  const { socket: back } = await connect(lobby);
  await lobby.room.webSocketMessage(back, envelope("hello", { credential }));
  const accelerated = lobby.storage.map.get("room");
  assert.ok(accelerated.deadlineAt < originalDeadline);
  assert.equal(accelerated.deadlineAt, CREATED_AT + CONFIRMATION_SECONDS * 1000,
    "reconnect applies the same confirmation floor as the last queue");
  assert.equal(accelerated.deadlineAccelerated, true);
  assert.equal(lobby.storage.alarms.at(-1), accelerated.deadlineAt);
  const changed = frames(back, "deadline_changed");
  assert.equal(changed.length, 1, "the shortened clock is announced once");
  assert.deepEqual(changed[0].payload, {
    phase: "picking", deadlineAt: accelerated.deadlineAt, accelerated: true
  });
});

test("a stranger mid-draft is a spectator, or nothing where spectators are off", async () => {
  const open = await openLobby();
  await startDraft(open);
  const { socket: watcher } = await connect(open);
  await open.room.webSocketMessage(watcher, envelope("hello", {}));
  const ack = frames(watcher, "hello_ack")[0];
  assert.equal(ack.payload.self.seat, null, "no seat is created after start");
  assert.equal(privateViews(watcher).length, 0, "a spectator holds no seat and sees no private pack");
  await open.room.webSocketMessage(watcher, envelope("queue_pick", {
    round: 1, pick: 1, cardInstanceId: "anything"
  }));
  assert.equal(lastError(watcher).payload.code, "forbidden");

  const closed = await openLobby({ spectators: false });
  await startDraft(closed);
  const { socket: refused } = await connect(closed);
  await closed.room.webSocketMessage(refused, envelope("hello", {}));
  assert.equal(lastError(refused).payload.code, "spectators_disabled");
  assert.equal(refused.closed?.code, 4001);
});

test("the host fills the empty seats with named bots and drafts a full pod", async () => {
  const context = makeRoom();
  const created = await (await initialize(context.room, {})).json();
  const { socket: host } = await connect(context);
  await context.room.webSocketMessage(host, envelope("hello", { hostClaim: created.hostClaim }));

  await context.room.webSocketMessage(host, envelope("fill_bots", {}));
  const lobby = context.storage.map.get("room");
  const botRows = lobby.participants.filter((entry) => entry.bot === true);
  assert.equal(botRows.length, 7, "every empty seat takes a bot participant");
  assert.deepEqual(botRows.map((entry) => entry.name), ["Bot 1", "Bot 2", "Bot 3", "Bot 4", "Bot 5", "Bot 6", "Bot 7"]);
  assert.ok(botRows.every((entry) => entry.connected === false), "a bot never connects");
  const layout = frames(host, "participants_changed").at(-1);
  assert.equal(layout.payload.participants.filter((entry) => entry.bot === true).length, 7,
    "the lobby can see which rows are bots");

  const version = context.storage.map.get("room").stateVersion;
  await context.room.webSocketMessage(host, envelope("start_draft", { expectedStateVersion: version }));

  const snapshot = context.storage.map.get("room");
  assert.equal(snapshot.phase, "picking");
  assert.equal(snapshot.draft.seats.length, 8, "the table fills to a full pod");
  assert.equal(snapshot.draft.seats.filter((seat) => seat.controller === "bot").length, 7);
  assert.equal(snapshot.draft.provisionalPicks.length, 7, "every bot queued before anyone heard the start");

  const announced = frames(host, "phase_changed").at(-1);
  const botSeats = announced.payload.seats.filter((seat) => seat.bot === true);
  assert.equal(botSeats.length, 7, "the table can see which seats are bots");
  const botIds = new Set(botRows.map((entry) => entry.id));
  assert.ok(botSeats.every((seat) => botIds.has(seat.participantId)),
    "a bot seat names its own participant row, so the board can name the bot");
  assert.ok(botSeats.every((seat) => seat.hasQueued === true), "and every bot shows as picked");

  const view = privateViews(host).at(-1);
  assert.equal(view.payload.pack.cards.length, 14, "the human's pack is untouched by bot queues");
});

test("filling bots respects the participant cap in crowded lobbies", async () => {
  const prepareCrowdedLobby = async (participantCount) => {
    const context = makeRoom();
    const created = await (await initialize(context.room, {})).json();
    const { socket: host } = await connect(context);
    await context.room.webSocketMessage(host, envelope("hello", { hostClaim: created.hostClaim }));
    for (let index = 1; index < participantCount; index += 1) {
      const { socket } = await connect(context);
      await context.room.webSocketMessage(socket, envelope("hello", {}));
    }
    return { ...context, host };
  };

  const full = await prepareCrowdedLobby(MAX_PARTICIPANTS);
  const fullBefore = full.storage.map.get("room");
  const lastSeated = fullBefore.participants.find((entry) => entry.seat === 7);
  await full.room.webSocketMessage(full.host, envelope("move_participant", {
    participantId: lastSeated.id, destination: "spectators"
  }));
  const fullVersion = full.storage.map.get("room").stateVersion;
  await full.room.webSocketMessage(full.host, envelope("fill_bots", {}));
  const fullAfter = full.storage.map.get("room");
  assert.equal(fullAfter.participants.length, MAX_PARTICIPANTS);
  assert.equal(fullAfter.participants.filter((entry) => entry.bot === true).length, 0,
    "a full lobby gains no bots even when it has an empty seat");
  assert.equal(fullAfter.stateVersion, fullVersion, "a capped fill is an acknowledged no-op");
  assert.equal(frames(full.host, "ack").at(-1).payload.applied, true);

  const partial = await prepareCrowdedLobby(MAX_PARTICIPANTS - 2);
  const seatedToRail = partial.storage.map.get("room").participants
    .filter((entry) => entry.seat !== null && entry.seat >= 2);
  for (const participant of seatedToRail) {
    await partial.room.webSocketMessage(partial.host, envelope("move_participant", {
      participantId: participant.id, destination: "spectators"
    }));
  }
  await partial.room.webSocketMessage(partial.host, envelope("fill_bots", {}));
  const partialAfter = partial.storage.map.get("room");
  const bots = partialAfter.participants.filter((entry) => entry.bot === true);
  assert.equal(partialAfter.participants.length, MAX_PARTICIPANTS,
    "bot fill stops when the participant cap is reached");
  assert.deepEqual(bots.map((entry) => entry.seat), [2, 3],
    "only the first empty seats are filled up to the remaining capacity");
});

test("a bot can be moved and removed like anyone, but never sent to the rail", async () => {
  const context = makeRoom();
  const created = await (await initialize(context.room, {})).json();
  const { socket: host } = await connect(context);
  await context.room.webSocketMessage(host, envelope("hello", { hostClaim: created.hostClaim }));
  await context.room.webSocketMessage(host, envelope("fill_bots", {}));

  const bot = context.storage.map.get("room").participants.find((entry) => entry.bot === true);
  const hostRow = context.storage.map.get("room").participants.find((entry) => entry.host);
  await context.room.webSocketMessage(host, envelope("move_participant", {
    participantId: bot.id, destination: hostRow.seat
  }));
  const swapped = context.storage.map.get("room");
  assert.equal(swapped.participants.find((entry) => entry.id === bot.id).seat, hostRow.seat,
    "a bot swaps into an occupied seat like anyone");
  assert.equal(swapped.participants.find((entry) => entry.id === hostRow.id).seat, bot.seat);

  await context.room.webSocketMessage(host, envelope("move_participant", {
    participantId: bot.id, destination: "spectators"
  }));
  assert.equal(lastError(host).payload.code, "invalid_target", "the rail is for people");

  await context.room.webSocketMessage(host, envelope("remove_participant", { participantId: bot.id }));
  const removed = context.storage.map.get("room");
  assert.ok(removed.participants.every((entry) => entry.id !== bot.id), "a bot removes cleanly");

  // Refilling tops the table back up without duplicating the bots that stayed.
  await context.room.webSocketMessage(host, envelope("fill_bots", {}));
  const refilled = context.storage.map.get("room");
  assert.equal(refilled.participants.filter((entry) => entry.bot === true).length, 7);
  assert.equal(new Set(refilled.participants.map((entry) => entry.name)).size,
    refilled.participants.length, "every name at the table stays distinct");
});

test("a spectator taking a bot seat removes the displaced bot", async () => {
  const lobby = await openLobby();
  await lobby.room.webSocketMessage(lobby.host, envelope("fill_bots", {}));
  await lobby.room.webSocketMessage(lobby.host, envelope("move_participant", {
    participantId: lobby.guestId, destination: "spectators"
  }));

  const before = lobby.storage.map.get("room");
  const bot = before.participants.find((entry) => entry.bot === true);
  const participantCount = before.participants.length;
  await lobby.room.webSocketMessage(lobby.host, envelope("move_participant", {
    participantId: lobby.guestId, destination: bot.seat
  }));

  const after = lobby.storage.map.get("room");
  assert.equal(after.participants.find((entry) => entry.id === lobby.guestId).seat, bot.seat);
  assert.ok(after.participants.every((entry) => entry.id !== bot.id),
    "the displaced bot leaves the room instead of becoming a spectator");
  assert.equal(after.participants.length, participantCount - 1);
  assert.ok(after.participants.every((entry) => entry.bot !== true || entry.seat !== null),
    "no bot can land on the spectator rail");
  assert.equal(frames(lobby.host, "participants_changed").at(-1).payload.participants.length,
    participantCount - 1, "the participant-list broadcast reflects the removed bot");
});

test("the ladder lets a player claim a bot's seat by themself", async () => {
  const lobby = await openLobby();
  await lobby.room.webSocketMessage(lobby.host, envelope("fill_bots", {}));

  const before = lobby.storage.map.get("room");
  const guestSeat = before.participants.find((entry) => entry.id === lobby.guestId).seat;
  const bot = before.participants.find((entry) => entry.bot === true);
  await lobby.room.webSocketMessage(lobby.guest, envelope("move_participant", {
    participantId: lobby.guestId, destination: bot.seat
  }));
  const swapped = lobby.storage.map.get("room");
  assert.equal(swapped.participants.find((entry) => entry.id === lobby.guestId).seat, bot.seat,
    "a seated player claims the bot's chair on their own say-so");
  assert.equal(swapped.participants.find((entry) => entry.id === bot.id).seat, guestSeat,
    "the placeholder keeps the pod whole by taking the vacated chair");

  // From the rail the same claim removes the bot, because nothing may land on the rail in its place.
  await lobby.room.webSocketMessage(lobby.guest, envelope("move_participant", {
    participantId: lobby.guestId, destination: "spectators"
  }));
  const target = lobby.storage.map.get("room").participants.find((entry) => entry.bot === true);
  await lobby.room.webSocketMessage(lobby.guest, envelope("move_participant", {
    participantId: lobby.guestId, destination: target.seat
  }));
  const after = lobby.storage.map.get("room");
  assert.equal(after.participants.find((entry) => entry.id === lobby.guestId).seat, target.seat);
  assert.ok(after.participants.every((entry) => entry.id !== target.id),
    "the bot a returning spectator displaces leaves the room");
});

test("after the human queues, the confirmation closes the pick and the bots queue again", async () => {
  const context = makeRoom();
  const created = await (await initialize(context.room, {})).json();
  const { socket: host } = await connect(context);
  await context.room.webSocketMessage(host, envelope("hello", { hostClaim: created.hostClaim }));
  await context.room.webSocketMessage(host, envelope("fill_bots", {}));
  const version = context.storage.map.get("room").stateVersion;
  await context.room.webSocketMessage(host, envelope("start_draft", { expectedStateVersion: version }));

  const view = privateViews(host).at(-1);
  await context.room.webSocketMessage(host, envelope("queue_pick", {
    round: 1, pick: 1, cardInstanceId: view.payload.pack.cards[0].instanceId
  }));
  const queuedRoom = context.storage.map.get("room");
  assert.ok(queuedRoom.deadlineAt <= context.clock.now + 5_000,
    "with the whole table queued, the confirmation floor is the only wait");
  const announced = frames(host, "deadline_changed").at(-1);
  assert.equal(announced.payload.deadlineAt, queuedRoom.deadlineAt,
    "every client hears the shortened deadline the moment it shortens");
  assert.equal(announced.payload.accelerated, true, "and hears that it is a reduction, not a fresh clock");

  context.clock.now = queuedRoom.deadlineAt;
  await context.room.alarm();
  const advanced = context.storage.map.get("room");
  assert.equal(advanced.draft.pick, 2, "the pick resolved");
  assert.equal(advanced.draft.provisionalPicks.length, 7, "the bots queued for the fresh pick at once");
  // The start-time shuffle may have seated the human anywhere in the ring.
  const humanSeat = advanced.draft.seats.find((seat) => seat.controller === "human").id;
  assert.equal(advanced.draft.provisionalPicks.filter((entry) => entry.seatId === humanSeat).length, 0,
    "and the human has not");
});

test("twenty-four dealt packs are globally unique and a full draft accounts for every card", async () => {
  const context = makeRoom();
  const created = await (await initialize(context.room, { timers: false })).json();
  const { socket: host } = await connect(context);
  await context.room.webSocketMessage(host, envelope("hello", { hostClaim: created.hostClaim }));
  await context.room.webSocketMessage(host, envelope("fill_bots", {}));
  const version = context.storage.map.get("room").stateVersion;
  await context.room.webSocketMessage(host, envelope("start_draft", { expectedStateVersion: version }));

  // Every pack of all three rounds exists in storage before anyone picks. Identities may
  // repeat across packs - the set is small and repeats are the honest arithmetic - but no
  // card instance is ever dealt twice, and no two packs hold the same cards.
  const started = context.storage.map.get("room");
  const dealt = [...started.draft.packsInFlight, ...started.draft.unopenedRounds.flat()];
  assert.equal(dealt.length, 24, "three rounds of eight packs are dealt up front");
  const instances = dealt.flatMap((pack) => pack.cards.map((card) => card.instanceId));
  assert.equal(instances.length, 24 * PACK_SIZE);
  assert.equal(new Set(instances).size, instances.length, "no card instance is ever dealt twice");
  const contents = dealt.map((pack) => pack.cards.map((card) => card.cardId).sort().join("|"));
  assert.equal(new Set(contents).size, 24, "no two packs hold an identical set of cards");

  // The human takes the first card of every pack. Ordinary untimed picks commit as soon
  // as the last needed choice lands; each sole-card pick gets its required five-second
  // confirmation window, which this deterministic clock advances explicitly.
  let guard = 0;
  for (;;) {
    const snapshot = context.storage.map.get("room");
    if (snapshot.phase === "complete") break;
    assert.ok(guard < 60, "the draft must complete");
    guard += 1;
    if (snapshot.phase === "review") {
      context.clock.now = snapshot.deadlineAt;
      await context.room.alarm();
      continue;
    }
    const view = privateViews(host).at(-1).payload;
    await context.room.webSocketMessage(host, envelope("queue_pick", {
      round: snapshot.draft.round, pick: snapshot.draft.pick,
      cardInstanceId: view.pack.cards[0].instanceId
    }));
    const queued = context.storage.map.get("room");
    if (queued.phase === "picking" && queued.draft.round === snapshot.draft.round
      && queued.draft.pick === snapshot.draft.pick) {
      assert.equal(view.pack.cards.length, 1, "only the forced final pick waits in an untimed room");
      context.clock.now = queued.deadlineAt;
      await context.room.alarm();
    }
  }

  const pools = context.storage.map.get("room").draft.pickedPools;
  assert.equal(pools.length, 8);
  assert.ok(pools.every((pool) => pool.cards.length === 3 * PACK_SIZE),
    "every seat drafted exactly forty-two cards");
  const picked = pools.flatMap((pool) => pool.cards.map((card) => card.instanceId));
  assert.equal(new Set(picked).size, 24 * PACK_SIZE, "every dealt card ends in exactly one pool");
});

test("a fresh join is counted only after its snapshot commits", async () => {
  const points = [];
  const context = makeRoom(CREATED_AT, {
    USAGE: { writeDataPoint: (point) => points.push(point) }
  });
  const created = await (await initialize(context.room, {})).json();
  const { socket } = await connect(context);
  const put = context.storage.put;
  context.storage.put = async () => { throw new Error("write refused"); };

  await assert.rejects(
    context.room.webSocketMessage(socket, envelope("hello", { hostClaim: created.hostClaim })),
    /write refused/u
  );
  assert.deepEqual(points.map((point) => point.blobs[0]), ["room_created"]);

  context.storage.put = put;
  await context.room.webSocketMessage(socket, envelope("hello", { hostClaim: created.hostClaim }));
  assert.deepEqual(points.map((point) => point.blobs[0]), ["room_created", "participant_joined"]);
});

test("analytics is best-effort when its optional binding is absent or refuses a write", async () => {
  const absent = makeRoom();
  const absentCreated = await (await initialize(absent.room, {})).json();
  const { socket: absentHost } = await connect(absent);
  await absent.room.webSocketMessage(absentHost, envelope("hello", { hostClaim: absentCreated.hostClaim }));
  assert.equal(frames(absentHost, "hello_ack").length, 1, "a missing courtesy binding cannot affect the room");

  const refused = makeRoom(CREATED_AT, {
    USAGE: { writeDataPoint: () => { throw new Error("analytics refused"); } }
  });
  const response = await initialize(refused.room, {});
  assert.equal(response.status, 201, "a refused room-created data point cannot affect creation");
  const created = await response.json();
  const { socket: refusedHost } = await connect(refused);
  await refused.room.webSocketMessage(refusedHost, envelope("hello", { hostClaim: created.hostClaim }));
  assert.equal(frames(refusedHost, "hello_ack").length, 1, "a refused join data point cannot affect joining");
});

test("fresh seated and railed joins are distinguished, while a returning credential is not recounted", async () => {
  const points = [];
  const context = makeRoom(CREATED_AT, {
    USAGE: { writeDataPoint: (point) => points.push(point) }
  });
  await initialize(context.room, {});

  const credentials = [];
  for (let joiner = 0; joiner < 9; joiner += 1) {
    const { socket } = await connect(context);
    await context.room.webSocketMessage(socket, envelope("hello", {}));
    credentials.push(frames(socket, "hello_ack")[0].payload.credential);
  }

  const joins = points.filter((point) => point.blobs[0] === "participant_joined");
  assert.deepEqual(joins.map((point) => point.doubles), [
    [1], [1], [1], [1], [1], [1], [1], [1], [0]
  ], "the first eight fresh identities are seated and the ninth is on the rail");

  const { socket: returning } = await connect(context);
  await context.room.webSocketMessage(returning, envelope("hello", { credential: credentials[0] }));
  assert.equal(points.filter((point) => point.blobs[0] === "participant_joined").length, 9,
    "credential reclaim is not another join");
});

test("anonymous usage facts flow to the analytics dataset, carrying no identities", async () => {
  const points = [];
  const env = { USAGE: { writeDataPoint: (point) => points.push(point) } };
  const context = makeRoom(CREATED_AT, env);
  const created = await (await initialize(context.room, { timers: false })).json();
  const { socket: host } = await connect(context);
  await context.room.webSocketMessage(host, envelope("hello", { hostClaim: created.hostClaim, name: "Jake" }));
  await context.room.webSocketMessage(host, envelope("fill_bots", {}));
  const version = context.storage.map.get("room").stateVersion;
  await context.room.webSocketMessage(host, envelope("start_draft", { expectedStateVersion: version }));

  let guard = 0;
  for (;;) {
    const snapshot = context.storage.map.get("room");
    if (snapshot.phase === "complete") break;
    assert.ok(guard < 60, "the draft must complete");
    guard += 1;
    if (snapshot.phase === "review") {
      context.clock.now = snapshot.deadlineAt;
      await context.room.alarm();
      continue;
    }
    const view = privateViews(host).at(-1).payload;
    await context.room.webSocketMessage(host, envelope("queue_pick", {
      round: snapshot.draft.round, pick: snapshot.draft.pick,
      cardInstanceId: view.pack.cards[0].instanceId
    }));
    const queued = context.storage.map.get("room");
    if (queued.phase === "picking" && queued.draft.round === snapshot.draft.round
      && queued.draft.pick === snapshot.draft.pick) {
      context.clock.now = queued.deadlineAt;
      await context.room.alarm();
    }
  }

  const events = points.map((point) => point.blobs[0]);
  assert.deepEqual(events.slice(0, 2), ["room_created", "participant_joined"],
    "the room and its first drafter are counted in order");
  assert.deepEqual(points[1].doubles, [1], "a seated join counts as seated");
  const started = points.find((point) => point.blobs[0] === "draft_started");
  assert.deepEqual(started.doubles, [1, 7], "one human, seven bots");
  const completed = points.find((point) => point.blobs[0] === "draft_completed");
  assert.equal(completed.doubles[0], 8, "eight seats drafted");
  assert.ok(completed.doubles[1] > 0, "the room's age at completion rides along");
  const serialized = JSON.stringify(points);
  assert.ok(!serialized.includes(CODE) && !serialized.includes("Jake") && !serialized.includes(created.hostClaim),
    "no room code, display name, or credential ever enters a data point");
});

test("bots draft legal, coherent decks with rare forced armour duplicates", async () => {
  const context = makeRoom();
  const created = await (await initialize(context.room, { timers: false })).json();
  const { socket: host } = await connect(context);
  await context.room.webSocketMessage(host, envelope("hello", { hostClaim: created.hostClaim }));
  await context.room.webSocketMessage(host, envelope("fill_bots", {}));
  const version = context.storage.map.get("room").stateVersion;
  await context.room.webSocketMessage(host, envelope("start_draft", { expectedStateVersion: version }));

  // The human takes the first card of every pack; the bots pick themselves through the policy.
  let guard = 0;
  for (;;) {
    const snapshot = context.storage.map.get("room");
    if (snapshot.phase === "complete") break;
    assert.ok(guard < 60, "the draft must complete");
    guard += 1;
    if (snapshot.phase === "review") {
      context.clock.now = snapshot.deadlineAt;
      await context.room.alarm();
      continue;
    }
    const view = privateViews(host).at(-1).payload;
    await context.room.webSocketMessage(host, envelope("queue_pick", {
      round: snapshot.draft.round, pick: snapshot.draft.pick,
      cardInstanceId: view.pack.cards[0].instanceId
    }));
    const queued = context.storage.map.get("room");
    if (queued.phase === "picking" && queued.draft.pick === snapshot.draft.pick) {
      context.clock.now = queued.deadlineAt;
      await context.room.alarm();
    }
  }

  const identity = new Map(OMENS_SET_SNAPSHOT.identities.map((entry) => [entry.id, entry]));
  const heroClasses = new Set(["wizard", "illusionist", "runeblade"]);
  const armourSlots = ["head", "chest", "arms", "legs"];
  const slotOf = (entry) => entry.cardType !== "equipment" ? null
    : entry.types.map((token) => token.toLowerCase()).find((token) => armourSlots.includes(token)) ?? null;

  const draft = context.storage.map.get("room").draft;
  const botSeats = draft.seats.filter((seat) => seat.controller === "bot");
  assert.equal(botSeats.length, 7, "the pod filled with seven bots");

  let botsWithDuplicateArmour = 0;
  for (const seat of botSeats) {
    const pool = draft.pickedPools.find((entry) => entry.seatId === seat.id).cards
      .map((card) => identity.get(card.cardId));

    // A duplicate slot is possible only at the forced, thin end of a pack. The precise policy
    // contract is covered by unit tests; this seeded pod guards that duplicates remain exceptional.
    const slots = pool.map(slotOf).filter((slot) => slot !== null);
    if (new Set(slots).size !== slots.length) botsWithDuplicateArmour += 1;

    // Once a bot has committed to a hero class, every class card it owns is that same class:
    // it never drafts a second, illegal class unless the earlier off-class rule forced its hand.
    // The class a bot commits to is the one it drafts most: it spends its early, rich picks in
    // that class, and the off-class cards it owns are the forced last-resort scraps from the
    // thin end of each pack, which the rules allow. So its committed class is its plurality -
    // at least as many cards as any other hero class.
    const committed = pool.map((entry) => entry.cardClass)
      .find((cardClass) => heroClasses.has(cardClass)) ?? null;
    if (committed !== null) {
      const drafted = (cardClass) => pool.filter((entry) => entry.cardClass === cardClass).length;
      for (const other of heroClasses) {
        assert.ok(drafted(committed) >= drafted(other),
          `seat ${seat.id} committed to ${committed} (${drafted(committed)}) yet drafted more ${other} (${drafted(other)})`);
      }
    }
  }
  assert.ok(botsWithDuplicateArmour <= 1,
    `at most one bot has a forced duplicate armour slot, got ${botsWithDuplicateArmour}`);
});

test("one pack keeps its integrity through every hand it passes at a full table", async () => {
  const context = makeRoom();
  const created = await (await initialize(context.room, { timers: false })).json();
  const { socket: host } = await connect(context);
  await context.room.webSocketMessage(host, envelope("hello", { hostClaim: created.hostClaim }));
  await context.room.webSocketMessage(host, envelope("fill_bots", {}));
  const version = context.storage.map.get("room").stateVersion;
  await context.room.webSocketMessage(host, envelope("start_draft", { expectedStateVersion: version }));

  const started = context.storage.map.get("room").draft;
  const ring = started.seats.map((seat) => seat.id);
  const neighbourOf = (seatId, direction) => {
    const index = ring.indexOf(seatId);
    return ring[direction === "left" ? (index + 1) % ring.length : (index - 1 + ring.length) % ring.length];
  };
  const poolOf = (draft, seatId) => draft.pickedPools.find((pool) => pool.seatId === seatId).cards;

  // Follow the pack that opens at the first seat through all fourteen changes of possession:
  // every time it moves, it must sit with exactly the right neighbour and hold exactly the
  // previous cards minus the one card its previous holder took, in unchanged order.
  const trackedId = started.packsInFlight[0].id;
  const original = started.packsInFlight[0].cards.map((card) => card.instanceId);
  assert.equal(original.length, PACK_SIZE);
  const taken = [];
  let guard = 0;
  for (;;) {
    const snapshot = context.storage.map.get("room");
    if (snapshot.phase !== "picking") break;
    assert.ok(guard < PACK_SIZE + 2, "round one must complete");
    guard += 1;

    const draft = snapshot.draft;
    const before = draft.packsInFlight.find((pack) => pack.id === trackedId);
    assert.ok(before !== undefined, "the tracked pack stays in flight for the whole round");
    const holder = before.atSeatId;
    const heldCards = before.cards.map((card) => card.instanceId);
    const poolBefore = poolOf(draft, holder).length;

    const view = privateViews(host).at(-1).payload;
    await context.room.webSocketMessage(host, envelope("queue_pick", {
      round: draft.round, pick: draft.pick, cardInstanceId: view.pack.cards[0].instanceId
    }));
    const queued = context.storage.map.get("room");
    if (queued.phase === "picking" && queued.draft.pick === draft.pick) {
      context.clock.now = queued.deadlineAt;
      await context.room.alarm();
    }

    // The holder's pool grew by exactly the card that left the tracked pack.
    const after = context.storage.map.get("room").draft;
    const poolAfter = poolOf(after, holder);
    assert.equal(poolAfter.length, poolBefore + 1, "the holder banked exactly one card");
    const gained = poolAfter[poolAfter.length - 1].instanceId;
    assert.ok(heldCards.includes(gained), "what the holder took is a card the pack really held");
    taken.push(gained);

    const passed = after.packsInFlight.find((pack) => pack.id === trackedId);
    if (passed !== undefined) {
      assert.equal(passed.atSeatId, neighbourOf(holder, draft.passDirection),
        "the pack moved to exactly the right neighbour");
      assert.deepEqual(passed.cards.map((card) => card.instanceId),
        heldCards.filter((instanceId) => instanceId !== gained),
        "the passed pack is the previous pack minus that one card, order untouched");
    } else {
      assert.equal(taken.length, PACK_SIZE, "the pack only ever disappears by running out");
    }
  }

  assert.equal(taken.length, PACK_SIZE, "fourteen hands each took exactly one card from it");
  assert.equal(new Set(taken).size, PACK_SIZE, "no card was ever taken twice");
  assert.deepEqual([...taken].sort(), [...original].sort(),
    "the fourteen cards taken are exactly the fourteen the pack was dealt with");
});

test("the accepted bots config is inert until the host fills seats", async () => {
  const lobby = await openLobby();
  await startDraft(lobby);
  const snapshot = lobby.storage.map.get("room");
  assert.equal(snapshot.draft.seats.length, 2);
  assert.ok(snapshot.draft.seats.every((seat) => seat.controller === "human"));
  assert.equal(snapshot.draft.provisionalPicks.length, 0, "nobody queues on anyone's behalf");
});

test("a table of bots does not confirm without a connected human", async () => {
  const context = makeRoom();
  const created = await (await initialize(context.room, {})).json();
  const { socket: host } = await connect(context);
  await context.room.webSocketMessage(host, envelope("hello", { hostClaim: created.hostClaim }));
  const version = context.storage.map.get("room").stateVersion;
  await context.room.webSocketMessage(host, envelope("start_draft", { expectedStateVersion: version }));
  const originalDeadline = context.storage.map.get("room").deadlineAt;

  // The lone human drops mid-pick with nothing queued; seven queued bots remain.
  await context.room.webSocketClose(host);

  const after = context.storage.map.get("room");
  assert.equal(after.deadlineAt, originalDeadline,
    "seven queued bots must not start the five-second confirmation on their own");
  assert.equal(after.deadlineAccelerated, false,
    "the draft waits at the judge schedule, not a bot-driven sprint");
});
