import assert from "node:assert/strict";
import test from "node:test";

import { createSounds } from "../src/sounds.ts";

/** A parameter that remembers its automation, so a test can read an envelope back. */
class FakeParam {
  constructor() {
    this.value = 0;
    this.events = [];
  }
  setValueAtTime(value, at) { this.events.push(["set", value, at]); }
  linearRampToValueAtTime(value, at) { this.events.push(["ramp", value, at]); }
}

class FakeOscillator {
  constructor(context) {
    this.context = context;
    this.type = "sine";
    this.frequency = new FakeParam();
    this.connected = [];
    this.startedAt = null;
    this.stoppedAt = null;
    this.cancelled = false;
  }
  connect(target) { this.connected.push(target); }
  start(at) {
    this.startedAt = at ?? this.context.currentTime;
    this.context.oscillators.push(this);
  }
  stop(at) {
    if (this.stoppedAt !== null && at === undefined) this.cancelled = true;
    this.stoppedAt = at ?? this.context.currentTime;
  }
}

class FakeContext {
  constructor() {
    this.currentTime = 100;
    this.state = "suspended";
    this.resumes = 0;
    this.oscillators = [];
    this.destination = { the: "speakers" };
  }
  resume() {
    this.resumes += 1;
    this.state = "running";
  }
  createOscillator() { return new FakeOscillator(this); }
  createGain() { return { gain: new FakeParam(), connect: () => {} }; }
}

const openSounds = () => {
  const contexts = [];
  const sounds = createSounds(() => {
    const context = new FakeContext();
    contexts.push(context);
    return context;
  });
  return { sounds, contexts };
};

test("the context opens once, on demand, and unlock resumes a suspended one", () => {
  const { sounds, contexts } = openSounds();
  assert.equal(contexts.length, 0, "nothing opens before a sound is needed");

  sounds.unlock();
  assert.equal(contexts.length, 1);
  assert.equal(contexts[0].resumes, 1, "a suspended context is resumed inside the gesture");
  sounds.unlock();
  assert.equal(contexts.length, 1, "one context serves the whole page");
  assert.equal(contexts[0].resumes, 1, "a running context is left alone");

  sounds.pop();
  sounds.packBeep();
  assert.equal(contexts.length, 1);
  assert.equal(contexts[0].oscillators.length, 2, "each cue is one oscillator, played now");
  assert.ok(contexts[0].oscillators.every((tone) => tone.startedAt === contexts[0].currentTime));
});

test("a rejected resume stays silent without becoming an unhandled rejection", async () => {
  const context = new FakeContext();
  context.resume = () => {
    context.resumes += 1;
    return Promise.reject(new Error("autoplay refused"));
  };
  const sounds = createSounds(() => context);

  sounds.unlock();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(context.resumes, 1);
});

test("a world with no audio at all stays silent without complaint", () => {
  const sounds = createSounds(() => null);
  sounds.unlock();
  sounds.pop();
  sounds.packBeep();
  sounds.armCountdown(5_000, 5_500);
  sounds.cancelCountdown();
});

test("the countdown ticks each remaining whole second at five and below, on the audio clock", () => {
  const { sounds, contexts } = openSounds();
  sounds.armCountdown(45_000, 5_500);

  const [context] = contexts;
  const ticks = context.oscillators;
  assert.equal(ticks.length, 5, "five seconds remaining means five ticks");
  assert.deepEqual(ticks.map((tone) => tone.startedAt - context.currentTime),
    [0.5, 1.5, 2.5, 3.5, 4.5],
    "each tick lands exactly on its own second, scheduled ahead on the audio clock");
  const final = ticks.at(-1);
  assert.deepEqual(final.frequency.events[0], ["set", 1320, context.currentTime + 4.5],
    "the final second rings higher than the even ticks before it");
  assert.deepEqual(ticks[0].frequency.events[0], ["set", 880, context.currentTime + 0.5]);
});

test("a deadline already inside the window only ticks the seconds that remain", () => {
  const { sounds, contexts } = openSounds();
  sounds.armCountdown(45_000, 2_200);
  // Offsets are compared in rounded milliseconds: audio-clock arithmetic is floating point.
  assert.deepEqual(contexts[0].oscillators.map((tone) =>
    Math.round((tone.startedAt - contexts[0].currentTime) * 1000)),
    [200, 1200], "seconds already gone are never ticked late");
});

test("re-arming the same deadline is a no-op; a new one replaces the scheduled ticks", () => {
  const { sounds, contexts } = openSounds();
  sounds.armCountdown(45_000, 5_500);
  sounds.armCountdown(45_000, 5_400);
  const [context] = contexts;
  assert.equal(context.oscillators.length, 5, "the same deadline never schedules twice");

  sounds.armCountdown(6_000, 4_100);
  const originals = context.oscillators.slice(0, 5);
  assert.ok(originals.every((tone) => tone.cancelled),
    "an accelerated deadline silences every tick of the replaced one");
  assert.equal(context.oscillators.length - originals.length, 4,
    "the new window ticks only its own remaining seconds");

  sounds.cancelCountdown();
  assert.ok(context.oscillators.every((tone) => tone.cancelled || tone.stoppedAt !== null));
  sounds.armCountdown(6_000, 4_100);
  assert.equal(context.oscillators.length, 13,
    "after an explicit cancel the same deadline may arm afresh");
});
