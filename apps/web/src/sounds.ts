/**
 * The table's three sounds: a pop when the story gains a line, a beep when a fresh pack lands
 * in hand, and the last five seconds of a pick ticked out loud. Every cue is synthesized on
 * the spot from oscillators - no audio file exists and none is fetched, so the page's
 * content-security policy names no media origin and nothing here touches the network.
 *
 * Every cue must still sound when the tab is hidden or the window sits behind another. The
 * room's frames arrive in background tabs, but JavaScript timers there are throttled to a
 * crawl - so the countdown is scheduled on the audio clock the moment a deadline is learned,
 * and never ticked from a timer. The browser's autoplay rules park a context created outside
 * a user gesture, which is why unlock() runs inside the door's own submit clicks.
 */

export interface ToneParam {
  value: number;
  setValueAtTime(value: number, at: number): unknown;
  linearRampToValueAtTime(value: number, at: number): unknown;
}

export interface ToneOscillator {
  type: "sine" | "square" | "sawtooth" | "triangle";
  readonly frequency: ToneParam;
  connect(target: unknown): unknown;
  start(at?: number): void;
  stop(at?: number): void;
}

export interface ToneGain {
  readonly gain: ToneParam;
  connect(target: unknown): unknown;
}

/** The slice of an AudioContext the sounds actually use; tests hand in a fake. */
export interface ToneContext {
  readonly currentTime: number;
  readonly state: string;
  resume(): unknown;
  createOscillator(): ToneOscillator;
  createGain(): ToneGain;
  readonly destination: unknown;
}

export interface TableSounds {
  /** Opens and resumes the context. Call from inside a real user gesture, or sounds stay parked. */
  unlock(): void;
  /** A short falling blip for a new story line - felt more than heard. */
  pop(): void;
  /** A single clear beep: a fresh pack is in hand. */
  packBeep(): void;
  /**
   * Ticks each remaining whole second at five and below, scheduled on the audio clock so a
   * throttled background tab still hears them land on time. The key is the deadline itself:
   * arming the same deadline twice is a no-op, a new deadline replaces the old ticks.
   */
  armCountdown(key: number, msRemaining: number): void;
  cancelCountdown(): void;
}

const COUNTDOWN_TICKS = 5;

export const createSounds = (open: () => ToneContext | null): TableSounds => {
  let audio: ToneContext | null = null;
  let opened = false;
  let scheduled: ToneOscillator[] = [];
  let armedFor: number | null = null;

  const context = (): ToneContext | null => {
    if (!opened) {
      opened = true;
      try {
        audio = open();
      } catch {
        audio = null;
      }
    }
    return audio;
  };

  /** One enveloped tone. The gain ramps bracket it so starting and stopping never click. */
  const tone = (
    ctx: ToneContext, at: number, fromHz: number, toHz: number, seconds: number, peak: number
  ): ToneOscillator => {
    const oscillator = ctx.createOscillator();
    const envelope = ctx.createGain();
    oscillator.type = "triangle";
    oscillator.frequency.setValueAtTime(fromHz, at);
    if (toHz !== fromHz) oscillator.frequency.linearRampToValueAtTime(toHz, at + seconds);
    envelope.gain.setValueAtTime(0, at);
    envelope.gain.linearRampToValueAtTime(peak, at + 0.008);
    envelope.gain.linearRampToValueAtTime(0, at + seconds);
    oscillator.connect(envelope);
    envelope.connect(ctx.destination);
    oscillator.start(at);
    oscillator.stop(at + seconds + 0.02);
    return oscillator;
  };

  const cancelCountdown = (): void => {
    armedFor = null;
    for (const oscillator of scheduled) {
      try {
        oscillator.stop();
      } catch {
        // An oscillator that already finished has nothing to stop.
      }
    }
    scheduled = [];
  };

  return {
    unlock: () => {
      const ctx = context();
      if (ctx !== null && ctx.state === "suspended") {
        try {
          void Promise.resolve(ctx.resume()).catch(() => {});
        } catch {
          // A refused resume just stays silent; the next gesture tries again.
        }
      }
    },
    pop: () => {
      const ctx = context();
      if (ctx === null) return;
      tone(ctx, ctx.currentTime, 520, 160, 0.09, 0.18);
    },
    packBeep: () => {
      const ctx = context();
      if (ctx === null) return;
      tone(ctx, ctx.currentTime, 660, 660, 0.12, 0.2);
    },
    armCountdown: (key, msRemaining) => {
      if (armedFor === key) return;
      cancelCountdown();
      armedFor = key;
      const ctx = context();
      if (ctx === null) return;
      for (let second = COUNTDOWN_TICKS; second >= 1; second -= 1) {
        const delay = (msRemaining - second * 1000) / 1000;
        if (delay < 0) continue;
        const at = ctx.currentTime + delay;
        // The final second lands higher and rings a touch longer; the rest are short even ticks.
        scheduled.push(second === 1
          ? tone(ctx, at, 1320, 1320, 0.16, 0.24)
          : tone(ctx, at, 880, 880, 0.07, 0.2));
      }
    },
    cancelCountdown
  };
};
