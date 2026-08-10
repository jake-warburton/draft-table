/**
 * The page's room mode: forms in front, one connection behind, the same table throughout.
 *
 * Create or join hands the page to a RoomClient; every server frame folds into one plain state
 * object and one render pass drives the pack, pool, status, and export regions. The server alone
 * drafts; this module renders its room projection and returns to the forms-only door on exit.
 * Storage, sockets, and clocks are the browser's own; this module only wires them.
 */

import { createRoomCode } from "@draft-table/contracts";
import type { DraftCard } from "@draft-table/draft";

import { FABRARY_IMPORT_URL, fabraryDeckName, fabraryEntries, fabraryImportLink, fabraryTextList } from "./fabrary.ts";
import { POOL_GROUPINGS, groupPool, type PoolGrouping } from "./pool.ts";
import { remainingMs, type ServerFrame } from "./protocol.ts";
import { RoomClient, type DriverSocket, type DriverStatus } from "./room-client.ts";
import { createRoom, readTypedCode, socketUrl } from "./rooms.ts";
import { createSounds, type ToneContext } from "./sounds.ts";
import { cardControl, clearCardPreview, clearUnusableMarks, faceDownDeck, identities, poolGroup, usableIn } from "./table-render.ts";

interface PublicParticipant {
  readonly id: string;
  readonly name: string;
  readonly host: boolean;
  readonly connected: boolean;
  readonly seat: number | null;
  readonly bot?: boolean;
}

interface PublicSeat {
  readonly seatId: string;
  readonly participantId: string | null;
  readonly bot?: boolean;
  readonly connected: boolean;
  readonly hasQueued: boolean;
}

interface PrivateView {
  readonly seatId: string;
  readonly pack: { readonly id: string; readonly cards: readonly DraftCard[] } | null;
  readonly pool: readonly DraftCard[] | null;
  readonly queued: string | null;
}

/** One line of the room's story, exactly as the server's feed records it. */
interface FeedEntry {
  readonly at: number;
  readonly type: string;
  readonly name: string;
}

/** The four safe options, tracked so the lobby's toggles can send the whole object back. */
interface RoomConfigState {
  readonly timers: boolean;
  readonly poolHidden: boolean;
  readonly spectators: boolean;
  readonly bots: boolean;
}

interface RoomPageState {
  code: string;
  selfId: string | null;
  phase: "lobby" | "picking" | "review" | "complete";
  participants: readonly PublicParticipant[];
  seats: readonly PublicSeat[];
  round: number;
  pick: number;
  packSize: number;
  passDirection: string;
  deadlineAt: number | null;
  view: PrivateView | null;
  grouping: PoolGrouping;
  notice: string;
  feed: readonly FeedEntry[];
  config: RoomConfigState | null;
}

/** The story box holds this many lines at most, the same bound the server keeps. */
const MAX_FEED_LINES = 100;

const readPassword = (value: string): string | null =>
  readTypedCode(value) ?? (value === "" ? null : value);

/**
 * Every story line in plain words. The box is a log, not a chat: nobody types into it, and a
 * line never carries anything the lobby list does not already show.
 */
const feedLine = (entry: FeedEntry): string => {
  switch (entry.type) {
    case "join": return `${entry.name} joined.`;
    case "reconnect": return `${entry.name} reconnected.`;
    case "disconnect": return `${entry.name} lost their connection.`;
    case "leave": return `${entry.name} left.`;
    case "removed": return `${entry.name} was removed.`;
    case "seats": return `${entry.name} rearranged the seats.`;
    case "bots": return `${entry.name} filled the empty seats with bots.`;
    case "start": return `${entry.name} started the draft.`;
    case "review": return "The pack is drafted. Review time.";
    case "completion": return "The draft is complete.";
    case "pack": return `Pack ${entry.name} is in hand.`;
    default: return "";
  }
};

const LOBBY_SEAT_COUNT = 8;

export interface RoomPageRegions {
  element(selector: string): HTMLElement;
}

export const initRoomsPage = (regions: RoomPageRegions): void => {
  const el = regions.element;
  const roomStatusRegion = el("#room-status");
  /**
   * The connection notice lives in the sidebar now; an empty notice hides its element so the
   * whole sidebar can collapse on screens that show nothing else.
   */
  const roomStatus = {
    set textContent(text: string) {
      roomStatusRegion.textContent = text;
      roomStatusRegion.hidden = text === "";
    }
  };
  const roomsSection = el("#rooms");
  const roomControls = el("#room-controls");
  const forms = el("#room-forms");
  const lobby = el("#room-lobby");
  const codeLabel = el("#room-code");
  const passwordLabel = el("#room-password");
  const finalSection = el("#final-table");
  const finalSeats = el("#final-seats");
  const finalNote = el("#final-note");
  const share = el("#room-share");
  const seatList = el("#lobby-seats");
  const spectatorList = el("#lobby-spectators");
  const botsControl = el("#lobby-bots");
  const randomizeControl = el("#lobby-randomize");
  const startControl = el("#lobby-start");
  const leaveControl = el("#room-leave");
  const sideExportControl = el("#room-export");
  const storySection = el("#room-story");
  const feedList = el("#room-feed");
  const deadlineRegion = el("#room-deadline");
  const deadlineBar = el("#deadline-bar") as HTMLProgressElement;
  const deadlineSeconds = el("#deadline-seconds");
  const deadlineLabel = el("#deadline-label");
  const packTitle = el("#pack-title");
  const packSection = el("#pack-section");
  const poolSection = el("#pool-section");
  const packRegion = el("#pack");
  const statusRegion = el("#status");
  const reviewHeading = el("#review-heading");
  const reviewPack = el("#review-pack");
  const poolRegion = el("#pool");
  const poolGroupingRegion = el("#pool-grouping");
  const poolCount = el("#pool-count");
  const exportRegion = el("#export");
  const exportLink = el("#export-link");
  const exportList = el("#export-list") as HTMLTextAreaElement;

  let client: RoomClient | null = null;
  let state: RoomPageState | null = null;
  let deadlineTicker: number | null = null;
  let deadlineTotalMs = 0;
  let activeRoomPassword: string | null = null;
  let roomCompletedAt: Date | null = null;

  // The table's sounds. The browser's own AudioContext arrives lazily on the first door click,
  // which is the user gesture the autoplay rules want; a world without one stays silent.
  const sounds = createSounds(() =>
    typeof AudioContext === "undefined" ? null : new AudioContext() as unknown as ToneContext);

  const self = (): PublicParticipant | undefined =>
    state?.participants.find(({ id }) => id === state?.selfId);

  /**
   * The invite is the page's own address with the code attached and the password in the
   * fragment, which stays in the browser and never reaches a server log. Carrying the password
   * is deliberate (2026-08-09): every room has one and the link is how it travels. Built once
   * per room, not per render, so copying is never interrupted.
   */
  const renderShare = (code: string, password: string | null): void => {
    const link = `${location.protocol}//${location.host}/?join=${code}${password === null ? "" : `#key=${encodeURIComponent(password)}`}`;
    const address = document.createElement("input") as HTMLInputElement;
    address.setAttribute("readonly", "");
    address.setAttribute("aria-label", "Invite link");
    address.value = link;
    const copy = document.createElement("button");
    copy.setAttribute("type", "button");
    copy.textContent = "Copy invite link";
    const copyStatus = document.createElement("span");
    copyStatus.setAttribute("role", "status");
    copy.onclick = () => {
      address.select();
      const copied = navigator.clipboard?.writeText(link);
      if (copied === undefined) {
        copyStatus.textContent = "Your browser would not copy it. The link is selected, so copy it yourself.";
        return;
      }
      copied.then(
        () => { copyStatus.textContent = "Copied."; },
        () => { copyStatus.textContent = "Your browser would not copy it. The link is selected, so copy it yourself."; }
      );
    };
    share.replaceChildren(address, copy, copyStatus);
  };

  /** Which participant is mid-drag; the closure, not the drag payload, is the real carrier. */
  let dragging: string | null = null;

  /**
   * One seat move, exactly as the room expects it; the server owns the swap semantics. A move
   * to where the person already stands is dropped here, so a fumbled drag never makes the room
   * announce a rearrangement that did not happen.
   */
  const sendMove = (participantId: string, destination: number | "spectators"): void => {
    const current = state?.participants.find(({ id }) => id === participantId)?.seat ?? null;
    if (destination === "spectators" ? current === null : current === destination) return;
    client?.send("move_participant", { participantId, destination });
  };

  const participantLabel = (occupant: PublicParticipant): string =>
    occupant.bot === true
      ? `🤖 ${occupant.name}`
      : `${occupant.name}${occupant.host ? " (host)" : ""}${occupant.connected ? "" : " (away)"}`;

  /**
   * The no-mouse path to the same moves: a picker beside each name. The host gets one on every
   * row and every destination; a player gets one on their own row only, offering only what the
   * ladder allows - an empty seat, a bot's seat, or the spectator rail, never another human's
   * place. A person can step to the rail or be removed from the room; a bot holds a seat or is
   * removed.
   */
  const seatPicker = (occupant: PublicParticipant, hosting: boolean,
    openToSelf: (position: number) => boolean): HTMLElement => {
    const picker = document.createElement("select") as HTMLSelectElement;
    picker.className = "seat-move";
    picker.setAttribute("data-picker-for", occupant.id);
    picker.setAttribute("aria-label", `Move ${occupant.name}`);
    for (let position = 0; position < LOBBY_SEAT_COUNT; position += 1) {
      if (!hosting && !openToSelf(position) && occupant.seat !== position) continue;
      const option = document.createElement("option");
      option.setAttribute("value", String(position));
      option.textContent = `Seat ${position + 1}`;
      picker.append(option);
    }
    if (occupant.bot !== true) {
      const spectate = document.createElement("option");
      spectate.setAttribute("value", "spectators");
      spectate.textContent = "Spectators";
      picker.append(spectate);
    }
    // The permanent host cannot be removed, so their own picker never offers it; a player's own
    // picker never offers it either, because leaving the room is the Leave button's job.
    if (hosting && !occupant.host) {
      const remove = document.createElement("option");
      remove.setAttribute("value", "remove");
      remove.textContent = occupant.bot === true ? "Remove bot" : "Remove from room";
      picker.append(remove);
    }
    picker.value = occupant.seat === null ? "spectators" : String(occupant.seat);
    picker.onchange = () => {
      if (picker.value === "remove") {
        client?.send("remove_participant", { participantId: occupant.id });
        return;
      }
      sendMove(occupant.id, picker.value === "spectators" ? "spectators" : Number(picker.value));
    };
    return picker;
  };

  /** A row the host can pick up: the name travels by closure, never by payload. */
  const draggableRow = (item: HTMLElement, occupant: PublicParticipant): void => {
    item.setAttribute("draggable", "true");
    item.ondragstart = (event: DragEvent) => {
      dragging = occupant.id;
      event.dataTransfer?.setData("text/plain", occupant.name);
    };
    item.ondragend = () => { dragging = null; };
  };

  /** A place the host can put someone down; a drop nobody started does nothing. */
  const dropTarget = (item: HTMLElement, destination: number | "spectators"): void => {
    item.ondragover = (event: DragEvent) => { event.preventDefault(); };
    item.ondrop = (event: DragEvent) => {
      event.preventDefault();
      if (dragging !== null) {
        const participant = state?.participants.find(({ id }) => id === dragging);
        if (destination === "spectators" && participant?.bot === true) {
          client?.send("remove_participant", { participantId: dragging });
        } else {
          sendMove(dragging, destination);
        }
      }
      dragging = null;
    };
  };

  /**
   * The live handlers the lobby passes into the seat grid. Their absence is the other prop:
   * a grid built without them renders the same rows immutable - no drags, no pickers, no drops.
   */
  interface SeatGridInteractive {
    readonly hosting: boolean;
    readonly openToSelf: (position: number) => boolean;
    readonly focusedOn: string | null;
    readonly refocus: { picker: HTMLElement | null };
    readonly selfId: string | null;
  }

  interface SeatGridProps {
    readonly seats: readonly (PublicParticipant | null)[];
    readonly interactive?: SeatGridInteractive;
    /** The viewer's own seat, marked "(you)"; the caller decides, the component only paints. */
    readonly youSeat?: number | null;
    /** The one highlighted seat, chosen entirely by the caller - never computed in here. */
    readonly highlightSeat?: number | null;
  }

  /** One row of the seat grid, shared by the lobby, its spectator rail, and the final table. */
  const seatRow = (
    occupant: PublicParticipant | null, position: number | null, props: SeatGridProps
  ): HTMLElement => {
    const item = document.createElement("li");
    item.className = ["seat-row",
      position !== null && position === props.youSeat ? "seat-you" : "",
      position !== null && position === props.highlightSeat ? "seat-opposite" : ""
    ].filter((part) => part !== "").join(" ");
    if (occupant === null) {
      item.textContent = "Empty seat";
    } else {
      const name = document.createElement("span");
      name.className = "seat-name";
      name.textContent = `${participantLabel(occupant)}${
        position !== null && position === props.youSeat ? " (you)" : ""}`;
      item.append(name);
      const live = props.interactive;
      // The host handles every row; a player handles exactly one - their own. No handlers
      // arrive at all on an immutable grid.
      if (live !== undefined && (live.hosting || occupant.id === live.selfId)) {
        draggableRow(item, occupant);
        const picker = seatPicker(occupant, live.hosting, live.openToSelf);
        if (occupant.id === live.focusedOn) live.refocus.picker = picker;
        item.append(picker);
      }
    }
    const live = props.interactive;
    if (live !== undefined && position !== null && (live.hosting || live.openToSelf(position))) {
      dropTarget(item, position);
    }
    return item;
  };

  /** The seat grid, prop-driven: the same component whether it is the lobby or a frozen table. */
  const seatGridRows = (props: SeatGridProps): HTMLElement[] =>
    props.seats.map((occupant, position) => seatRow(occupant, position, props));

  /** What the lobby rows are built from; while it holds still, the rows are left alone. */
  let lobbySeating = "";

  const renderLobby = (): void => {
    if (state === null) return;
    codeLabel.textContent = state.code;
    const hosting = self()?.host === true;
    botsControl.hidden = !hosting;
    randomizeControl.hidden = !hosting;
    startControl.hidden = !hosting;

    // Frames that change nothing about the people - acks, notices, deadlines - must not tear
    // the rows down: the host may have a picker open, and a rebuild would close it under them.
    const seating = JSON.stringify([state.code, hosting, state.participants.map((entry) =>
      [entry.id, entry.name, entry.host, entry.connected, entry.seat, entry.bot === true])]);
    if (seating === lobbySeating) return;
    lobbySeating = seating;

    // A genuine change rebuilds, so if the host was mid-pick, the same participant's fresh
    // picker takes the focus back rather than dropping the keyboard on the page body.
    const focusedOn = document.activeElement?.getAttribute("data-picker-for") ?? null;
    const refocus: { picker: HTMLElement | null } = { picker: null };
    const seated = new Map(state.participants.filter((entry) => entry.seat !== null)
      .map((entry) => [entry.seat as number, entry]));
    // The ladder's floor plan for a player: a seat is open to them when nobody human holds it.
    const openToSelf = (position: number): boolean => {
      const holder = seated.get(position);
      return holder === undefined || holder.bot === true;
    };
    const interactive: SeatGridInteractive = {
      hosting, openToSelf, focusedOn, refocus, selfId: state.selfId
    };

    seatList.replaceChildren(...seatGridRows({
      seats: Array.from({ length: LOBBY_SEAT_COUNT }, (unused, position) => seated.get(position) ?? null),
      interactive
    }));
    spectatorList.replaceChildren(...state.participants.filter((entry) => entry.seat === null)
      .map((entry) => seatRow(entry, null, { seats: [], interactive })));
    dropTarget(spectatorList, "spectators");
    refocus.picker?.focus();
  };

  /** A public name for a seat; the board never needs more than the lobby already shows. */
  const seatName = (participantId: string | null): string => {
    if (participantId === null) return "Empty seat";
    return state?.participants.find(({ id }) => id === participantId)?.name ?? "A drafter";
  };

  /**
   * What a spectator watches instead of a pack: the seats around the table, who has picked and
   * who is still thinking, and who has slipped away - all of it public, none of it a card.
   */
  const tableBoard = (): HTMLElement => {
    const board = document.createElement("ol");
    board.className = "table-board";
    board.setAttribute("aria-label", "Seats at the table");
    const picking = state?.phase === "picking";
    for (const seat of state?.seats ?? []) {
      const item = document.createElement("li");
      const name = document.createElement("span");
      name.className = "board-name";
      name.textContent = seat.bot === true
        ? `🤖 ${state?.participants.find(({ id }) => id === seat.participantId)?.name ?? "Bot"}`
        : seatName(seat.participantId);
      item.append(name);
      if ((seat.participantId !== null || seat.bot === true) && picking) {
        const mark = document.createElement("span");
        mark.className = seat.hasQueued ? "board-picked" : "board-picking";
        mark.textContent = seat.hasQueued ? "picked" : "picking…";
        item.append(mark);
      }
      if (seat.participantId !== null && seat.bot !== true && !seat.connected) {
        const away = document.createElement("span");
        away.className = "board-away";
        away.textContent = "away";
        item.append(away);
      }
      board.append(item);
    }
    return board;
  };

  const renderDraft = (): void => {
    if (state === null) return;
    clearCardPreview();
    const review = state.phase === "review";
    const complete = state.phase === "complete";
    const spectating = self()?.seat === null;
    // While picking, the table speaks through the clock bar alone; the one heading that earns
    // its place is the review title between packs.
    packTitle.hidden = !review;
    reviewHeading.hidden = !review;
    reviewPack.textContent = String(Math.max(1, state.round - 1));
    const queuedNote = state.view?.queued === null ? "Choose a card." : "Queued. You may still change it.";
    // The status line stays for screen readers but no longer takes the room's space.
    statusRegion.className = "visually-hidden";
    statusRegion.textContent = complete
      ? spectating ? "Draft complete." : "Draft complete. Your pool is below."
      : spectating
        ? `Round ${state.round}, pick ${state.pick}. You are watching from the rail.`
        : review
          ? `Pack ${Math.max(1, state.round - 1)} drafted. Review your pool; pack ${state.round} arrives shortly.`
          : `Round ${state.round}, pick ${state.pick}. ${queuedNote} Packs pass ${
              state.passDirection === "left" ? "to the left" : "to the right"}.`;

    // A spectator needs no pack guard here: they hold no private view, so the pack is already
    // empty, and the board branch below never consults it anyway.
    const pack = review || complete ? [] : state.view?.pack?.cards ?? [];
    packRegion.replaceChildren(...(spectating && !complete ? [tableBoard()] : pack.map((card) => {
      const control = cardControl(card, () => {
        if (client === null || state === null) return;
        client.send("queue_pick", { round: state.round, pick: state.pick, cardInstanceId: card.instanceId });
      });
      // The queued card stays visibly chosen across re-renders and replacements.
      control.setAttribute("aria-pressed", String(card.instanceId === state?.view?.queued));
      return control;
    })));

    const pool = state.view?.pool ?? null;
    // A hidden pool still has a public size: one card per resolved pick this draft.
    const banked = (state.round - 1) * 14 + (state.pick - 1);
    const paintPoolCount = (): void => {
      if (pool === null) {
        poolCount.textContent = spectating ? "none" : String(banked);
        return;
      }
      const usable = usableIn(pool);
      poolCount.textContent = usable === pool.length
        ? String(pool.length)
        : `${usable} of ${pool.length} usable`;
    };
    paintPoolCount();
    poolGroupingRegion.hidden = pool === null;
    poolGroupingRegion.replaceChildren(...(pool === null ? [] : POOL_GROUPINGS.map((choice) => {
      const control = document.createElement("button");
      control.setAttribute("type", "button");
      control.className = "grouping";
      control.setAttribute("aria-pressed", String(choice.id === state?.grouping));
      control.textContent = choice.label;
      control.onclick = () => {
        if (state !== null) state.grouping = choice.id;
        render();
      };
      return control;
    })));
    poolRegion.replaceChildren(...(pool === null
      ? [spectating
          ? (() => {
              const notice = document.createElement("p");
              notice.className = "pool-hidden";
              notice.textContent = "You are watching; there is no pool of your own.";
              return notice;
            })()
          : faceDownDeck(banked)]
      : groupPool(pool, state.grouping, identities)
          .map(({ label, cards }) => poolGroup(label, cards, paintPoolCount))));

    exportRegion.hidden = !complete || pool === null;
    if (complete && pool !== null) {
      const entries = fabraryEntries(pool, identities);
      // The name carries the moment the draft finished, from this drafter's own clock.
      const deckName = fabraryDeckName(roomCompletedAt as Date);
      exportList.value = fabraryTextList(entries, deckName);
      const importHref = fabraryImportLink(entries, deckName) ?? FABRARY_IMPORT_URL;
      exportLink.setAttribute("href", importHref);
      sideExportControl.setAttribute("href", importHref);
    }
    // The finished screen swaps the sidebar's way out for the way onward: the blue export
    // sits under the chat where Leave stood, for anyone who does not spot the page scrolls.
    // The room lets itself out within the hour regardless.
    sideExportControl.hidden = !complete || pool === null;
    leaveControl.hidden = complete && pool !== null;

    // The finished screen also shows the table one last time: the same seat component the
    // lobby uses, frozen, with the drafter's round-one opponent lit - opposite seats pair
    // first (Seat 1 plays 5, 2 plays 6, 3 plays 7, 4 plays 8).
    finalSection.hidden = !complete;
    if (complete) {
      const byId = new Map(state.participants.map((entry) => [entry.id, entry]));
      const finalSeatOccupants = state.seats.map((seat) => {
        if (seat.participantId === null) return null;
        return byId.get(seat.participantId) ?? Object.freeze({
          id: seat.participantId, name: "A drafter", host: false, connected: true,
          seat: null, bot: seat.bot === true
        });
      });
      const youSeat = state.seats.findIndex((seat) => seat.participantId === state?.selfId);
      const highlightSeat = youSeat >= 0 && state.seats.length % 2 === 0
        ? (youSeat + state.seats.length / 2) % state.seats.length
        : null;
      finalSeats.replaceChildren(...seatGridRows({
        seats: finalSeatOccupants,
        youSeat: youSeat >= 0 ? youSeat : null,
        highlightSeat
      }));
      const opponent = highlightSeat === null ? null : finalSeatOccupants[highlightSeat] ?? null;
      finalNote.hidden = opponent === null;
      finalNote.textContent = opponent === null
        ? ""
        : `${opponent.name} plays you first: opposite seats pair for round one.`;
    }
  };

  /** New rounds are announced once each; the counter only ever climbs. */
  let announcedPack = 0;

  const appendFeed = (entry: FeedEntry): void => {
    if (state === null) return;
    state.feed = [...state.feed, entry].slice(-MAX_FEED_LINES);
  };

  /** The story box: visible for the whole life of a room, newest line at the bottom. */
  const renderStory = (): void => {
    if (state === null) return;
    storySection.hidden = false;
    feedList.replaceChildren(...state.feed.flatMap((entry) => {
      const words = feedLine(entry);
      if (words === "") return [];
      const item = document.createElement("li");
      item.textContent = words;
      return [item];
    }));
    feedList.scrollTop = feedList.scrollHeight;
  };

  const stopTicker = (): void => {
    if (deadlineTicker !== null) {
      clearInterval(deadlineTicker);
      deadlineTicker = null;
    }
  };

  /**
   * The bar's caption carries the table's live facts - which pack and pick this is, and how
   * many seats have picked - so the region shows through picking and review even when the room
   * runs without timers; only the countdown itself needs a deadline.
   */
  const renderDeadline = (): void => {
    const showing = state !== null && client !== null
      && (state.phase === "picking" || state.phase === "review");
    if (!showing || state === null || client === null) {
      deadlineRegion.hidden = true;
      stopTicker();
      sounds.cancelCountdown();
      return;
    }
    deadlineRegion.hidden = false;
    const queuedCount = state.seats.filter((seat) => seat.hasQueued).length;
    deadlineLabel.textContent = state.phase === "review"
      ? `Pack ${Math.max(1, state.round - 1)} review`
      : `Pack ${state.round} · Pick ${state.pick} · ${queuedCount}/${state.seats.length} picked`;
    const timed = state.deadlineAt !== null;
    deadlineBar.hidden = !timed;
    deadlineSeconds.hidden = !timed;
    // The audible countdown belongs to picking deadlines alone; the deadline itself is the
    // arming key, so renders repeat harmlessly and an accelerated clock re-schedules its ticks.
    if (state.phase === "picking" && state.deadlineAt !== null) {
      sounds.armCountdown(state.deadlineAt,
        remainingMs(client.clockEstimate(), state.deadlineAt, Date.now()));
    } else {
      sounds.cancelCountdown();
    }
    if (!timed) {
      stopTicker();
      return;
    }
    const update = (): void => {
      if (state === null || state.deadlineAt === null || client === null) return;
      const left = remainingMs(client.clockEstimate(), state.deadlineAt, Date.now());
      deadlineSeconds.textContent = `${Math.ceil(left / 1000)}s`;
      deadlineBar.max = 1000;
      deadlineBar.value = deadlineTotalMs <= 0 ? 0 : Math.round((left / deadlineTotalMs) * 1000);
    };
    update();
    if (deadlineTicker === null) {
      deadlineTicker = setInterval(update, 250) as unknown as number;
    }
  };

  const render = (): void => {
    if (state === null) return;
    const inLobby = state.phase === "lobby";
    const complete = state.phase === "complete";
    forms.hidden = true;
    lobby.hidden = !inLobby;
    // Each phase is its own screen: the lobby lives in the rooms section, the draft owns the
    // table, and completion is the results page - pool and hand-off, no pack, no forms.
    roomsSection.hidden = !inLobby;
    packSection.hidden = inLobby || complete;
    poolSection.hidden = inLobby;
    if (inLobby) {
      packRegion.replaceChildren();
      exportRegion.hidden = true;
      renderLobby();
      statusRegion.textContent = state.notice;
    } else {
      renderDraft();
    }
    renderStory();
    renderDeadline();
  };

  const applyFrame = (frame: ServerFrame): void => {
    if (state === null) return;
    const payload = frame.payload as Record<string, unknown>;
    const applyPhase = (phase: RoomPageState["phase"], completedAt?: number): void => {
      if (phase === "complete" && completedAt !== undefined) roomCompletedAt = new Date(completedAt);
      else if (phase === "complete" && roomCompletedAt === null) roomCompletedAt = new Date();
      if (phase !== "complete" && state?.phase === "complete") roomCompletedAt = null;
      state!.phase = phase;
    };
    switch (frame.type) {
      case "hello_ack": {
        const selfInfo = payload.self as { id?: string } | undefined;
        if (typeof selfInfo?.id === "string") state.selfId = selfInfo.id;
        return;
      }
      case "snapshot": {
        const snapshotFeed = ((payload.feed ?? []) as FeedEntry[]).slice(-MAX_FEED_LINES);
        const completionEvent = snapshotFeed.find((entry) => entry.type === "completion");
        applyPhase(payload.phase as RoomPageState["phase"], completionEvent?.at);
        state.participants = (payload.participants ?? []) as PublicParticipant[];
        state.config = (payload.config ?? null) as RoomConfigState | null;
        state.feed = snapshotFeed;
        const draft = payload.draft as Record<string, unknown> | undefined;
        if (draft !== undefined) {
          state.round = draft.round as number;
          state.pick = draft.pick as number;
          state.packSize = draft.packSize as number;
          state.passDirection = draft.passDirection as string;
          state.seats = (draft.seats ?? []) as PublicSeat[];
        }
        // The server's story never carries the page's own pack line, so a snapshot - a fresh
        // join or a reconnect mid-draft - re-derives it for the round actually in hand, and
        // arms the once-per-round guard so later frames cannot repeat it.
        if (draft !== undefined) {
          announcedPack = state.round;
          if (state.phase === "picking") appendFeed({ at: 0, type: "pack", name: String(state.round) });
        }
        if (typeof payload.deadlineAt === "number" || payload.deadlineAt === null) {
          state.deadlineAt = payload.deadlineAt as number | null;
          // A joiner or reconnector learns the deadline from the snapshot alone, so the bar
          // measures from whatever remains at arrival rather than staying empty.
          if (state.deadlineAt !== null && client !== null) {
            deadlineTotalMs = Math.max(0, remainingMs(client.clockEstimate(), state.deadlineAt, Date.now()));
          }
        }
        break;
      }
      case "config_changed":
        state.config = ((payload.config ?? null)) as RoomConfigState | null;
        break;
      case "participants_changed":
      case "seat_layout_changed":
        state.participants = (payload.participants ?? state.participants) as PublicParticipant[];
        break;
      case "phase_changed": {
        applyPhase(payload.phase as RoomPageState["phase"]);
        state.round = payload.round as number;
        state.pick = payload.pick as number;
        state.packSize = payload.packSize as number;
        state.passDirection = payload.passDirection as string;
        state.seats = (payload.seats ?? []) as PublicSeat[];
        // The server's story covers people and milestones; the fresh pack in hand is the one
        // line the page adds itself, exactly once per round.
        if (state.phase === "picking" && state.round > announcedPack) {
          announcedPack = state.round;
          appendFeed({ at: 0, type: "pack", name: String(state.round) });
        }
        break;
      }
      case "deadline_changed": {
        state.deadlineAt = (payload.deadlineAt ?? null) as number | null;
        // One clock, the server's. A fresh phase deadline re-bases the bar; an accelerated one
        // reduces the same bar to what little remains, which is the whole point of showing it.
        if (state.deadlineAt !== null && client !== null && payload.accelerated !== true) {
          deadlineTotalMs = Math.max(0, remainingMs(client.clockEstimate(), state.deadlineAt, Date.now()));
        }
        break;
      }
      case "queue_status_changed": {
        const seatId = payload.seatId as string;
        state.seats = state.seats.map((seat) =>
          seat.seatId === seatId ? { ...seat, hasQueued: payload.hasQueued === true } : seat);
        break;
      }
      case "private_pack_pool": {
        const view = payload as unknown as PrivateView;
        // A pack you have not seen before is in hand - the one moment worth a beep, and it
        // arrives by socket even in a background tab.
        if (view.pack !== null && view.pack.id !== state.view?.pack?.id) sounds.packBeep();
        state.view = view;
        break;
      }
      case "feed_appended": {
        const entry = payload.event as FeedEntry;
        if (entry.type === "completion" && state.phase === "complete") {
          roomCompletedAt = new Date(entry.at);
        }
        // Only a line that actually shows in the story box pops; silent event types stay silent.
        if (feedLine(entry) !== "") sounds.pop();
        appendFeed(entry);
        break;
      }
      case "ack":
        if (typeof payload.queued === "string" && state.view !== null) {
          state.view = { ...state.view, queued: payload.queued };
        }
        break;
      case "error":
        state.notice = `The room said no: ${String(payload.code ?? "unknown")}.`;
        roomStatus.textContent = state.notice;
        return;
      case "room_closed":
        endRoom("The room closed.");
        return;
      default:
        return;
    }
    render();
  };

  const endRoom = (message: string): void => {
    clearCardPreview();
    sounds.cancelCountdown();
    if (deadlineTicker !== null) {
      clearInterval(deadlineTicker);
      deadlineTicker = null;
    }
    deadlineTotalMs = 0;
    lobbySeating = "";
    clearUnusableMarks();
    // The sidebar's swap belongs to a finished room; the door gets its ordinary controls back.
    sideExportControl.hidden = true;
    leaveControl.hidden = false;
    // The door shows the forms and nothing of the table that was.
    packSection.hidden = true;
    poolSection.hidden = true;
    exportRegion.hidden = true;
    finalSection.hidden = true;
    packRegion.replaceChildren();
    poolRegion.replaceChildren();
    finalSeats.replaceChildren();
    reviewHeading.hidden = true;
    statusRegion.className = "";
    client?.stop("done");
    client = null;
    state = null;
    roomCompletedAt = null;
    forms.hidden = false;
    lobby.hidden = true;
    roomsSection.hidden = false;
    roomControls.hidden = true;
    storySection.hidden = true;
    feedList.replaceChildren();
    deadlineRegion.hidden = true;
    roomStatus.textContent = message;
  };

  const onStatus = (status: DriverStatus): void => {
    switch (status.state) {
      case "connecting":
        roomStatus.textContent = "Connecting…";
        return;
      case "connected":
        roomStatus.textContent = "Connected.";
        return;
      case "reconnecting":
        roomStatus.textContent = "Connection lost. Trying again…";
        return;
      case "superseded":
        endRoom("This room is open in a newer tab; this one stepped aside.");
        return;
      case "refused": {
        const missingPassword = status.reason === "wrong_password" && activeRoomPassword === null;
        endRoom(status.reason === "wrong_password"
          ? missingPassword
            ? "Password required. Enter the room password to join."
            : "Incorrect password."
          : `The room turned this join away (${status.reason}).`);
        if (status.reason === "wrong_password") {
          (el("#join-password") as HTMLInputElement).focus();
        }
        return;
      }
      case "closed":
        if (state !== null) endRoom("Left the room.");
        return;
      default:
        return;
    }
  };

  const enterRoom = (code: string, hello: { name?: string; password?: string; hostClaim?: string }): void => {
    clearCardPreview();
    clearUnusableMarks();
    // The password is never kept by the browser: it lives in memory for this room's life,
    // and a returning drafter brings it back by link or by typing it (decided 2026-08-09).
    const password = hello.password ?? null;
    deadlineTotalMs = 0;
    roomCompletedAt = null;
    lobbySeating = "";
    state = {
      code,
      selfId: null,
      phase: "lobby",
      participants: [],
      seats: [],
      round: 1,
      pick: 1,
      packSize: 14,
      passDirection: "left",
      deadlineAt: null,
      view: null,
      grouping: "number",
      notice: "Waiting for the room…",
      feed: [],
      config: null
    };
    announcedPack = 0;
    roomControls.hidden = false;
    // Whoever supplied or previously accepted the password keeps it on the lobby line and invite.
    activeRoomPassword = password;
    passwordLabel.textContent = activeRoomPassword === null ? "" : `Password: ${activeRoomPassword}`;
    passwordLabel.hidden = activeRoomPassword === null;
    renderShare(code, activeRoomPassword);
    client = new RoomClient(code, hello, {
      openSocket: (roomCode) =>
        new WebSocket(socketUrl(location.protocol, location.host, roomCode)) as unknown as DriverSocket,
      now: () => Date.now(),
      schedule: (callback, delayMs) => {
        const timer = setTimeout(callback, delayMs);
        return () => clearTimeout(timer);
      },
      loadStored: (key) => localStorage.getItem(key),
      store: (key, value) => localStorage.setItem(key, value),
      onFrame: applyFrame,
      onStatus
    });
    client.connect();
    render();
  };

  (el("#create-form") as HTMLFormElement).onsubmit = (event) => {
    event.preventDefault();
    // The submit click is a real user gesture - the one moment the autoplay rules let the
    // page's sounds come to life, and it must happen before any await loses the activation.
    sounds.unlock();
    // Rooms carry no chosen name; the minted eight-character code is the room's whole identity.
    // The host's own name travels the same optional way a joiner's does.
    const name = (el("#create-name") as HTMLInputElement).value.trim();
    // Nobody chooses a password: every room gets one, minted like a room code so it reads
    // aloud and retypes by the same forgiving rules. The browser supplies the entropy.
    const password = createRoomCode((byteCount) => crypto.getRandomValues(new Uint8Array(byteCount)));
    const options = {
      password,
      timers: (el("#create-timers") as HTMLInputElement).checked,
      poolHidden: (el("#create-pool-hidden") as HTMLInputElement).checked,
      spectators: (el("#create-spectators") as HTMLInputElement).checked
    };
    roomStatus.textContent = "Creating the room…";
    void createRoom(options, (path, init) => fetch(path, init)).then((outcome) => {
      if (!outcome.ok) {
        roomStatus.textContent = outcome.reason === "invalid"
          ? "The room settings were not accepted."
          : outcome.reason === "unavailable"
            ? "No room code was free; try again."
            : "Creating the room failed. Is the server reachable?";
        return;
      }
      enterRoom(outcome.code, {
        hostClaim: outcome.hostClaim,
        password,
        ...(name === "" ? {} : { name })
      });
    });
  };

  (el("#join-form") as HTMLFormElement).onsubmit = (event) => {
    event.preventDefault();
    sounds.unlock();
    const code = readTypedCode((el("#join-code") as HTMLInputElement).value);
    if (code === null) {
      roomStatus.textContent = "That is not a room code. Codes are eight letters and numbers.";
      return;
    }
    const name = (el("#join-name") as HTMLInputElement).value.trim();
    // A password read off the host's screen forgives spelling the way a code does; anything
    // that is not code-shaped passes through untouched for a room keyed some other way.
    const typedPassword = (el("#join-password") as HTMLInputElement).value;
    const password = readPassword(typedPassword);
    enterRoom(code, {
      ...(name === "" ? {} : { name }),
      ...(password === null ? {} : { password })
    });
  };

  // One action on the seat screen itself: the empty seats fill with named bots, visibly, now.
  // Each bot then sits in the list like anyone else, movable and removable one by one.
  botsControl.onclick = () => {
    client?.send("fill_bots", {});
  };
  randomizeControl.onclick = () => {
    client?.send("set_seat_randomization", { mode: "randomize_now" });
  };
  startControl.onclick = () => {
    if (client === null || state === null) return;
    client.send("start_draft", { expectedStateVersion: client.lastSeenVersion() ?? 0 });
  };
  leaveControl.onclick = () => {
    client?.leave();
    endRoom("Left the room.");
  };

  // An invite link opens on the door with the join form already filled in. Its key follows the
  // same code-or-literal rule as the join field, while an invalid room code changes nothing.
  const invited = readTypedCode(new URLSearchParams(globalThis.location?.search ?? "").get("join") ?? "");
  if (invited !== null) {
    (el("#join-code") as HTMLInputElement).value = invited;
    const invitedKey = readPassword(
      new URLSearchParams((globalThis.location?.hash ?? "").replace(/^#/u, "")).get("key") ?? "");
    if (invitedKey !== null) (el("#join-password") as HTMLInputElement).value = invitedKey;
    roomStatus.textContent = `You are invited to room ${invited}.`;
    (el("#join-name") as HTMLInputElement).focus();
  }
};
