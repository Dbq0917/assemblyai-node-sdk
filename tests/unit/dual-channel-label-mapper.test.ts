import { StreamingWord, TurnEvent } from "../../src";
import {
  attributeTurn,
  attributeWord,
  rollUpTurnChannel,
  VadTimeline,
} from "../../src/services/streaming/label-mapper";
import { VadFrame } from "../../src/types/streaming/dual-channel";

function frame(
  ts: number,
  channel: string,
  active: boolean,
  rms = active ? 0.5 : 0,
): VadFrame {
  return { ts, channel, active, rms };
}

function buildTimeline(frames: VadFrame[]): VadTimeline {
  const t = new VadTimeline(60_000);
  for (const f of frames) t.pushFrame(f);
  return t;
}

describe("attributeWord", () => {
  const params = { dominanceRatio: 4 };

  it("returns 'unknown' for a window with no VAD frames", () => {
    const t = new VadTimeline(60_000);
    const ch = attributeWord(
      { start: 0, end: 200, confidence: 1, text: "hi", word_is_final: true },
      t,
      params,
    );
    expect(ch).toBe("unknown");
  });

  it("returns 'mic' when only mic frames are active in the window", () => {
    const t = buildTimeline([
      frame(10, "mic", true),
      frame(30, "mic", true),
      frame(50, "mic", true),
    ]);
    const ch = attributeWord(
      { start: 0, end: 100, confidence: 1, text: "hello", word_is_final: true },
      t,
      params,
    );
    expect(ch).toBe("mic");
  });

  it("returns 'system' when only system frames are active", () => {
    const t = buildTimeline([
      frame(10, "system", true),
      frame(30, "system", true),
    ]);
    const ch = attributeWord(
      { start: 0, end: 100, confidence: 1, text: "ok", word_is_final: true },
      t,
      params,
    );
    expect(ch).toBe("system");
  });

  it("returns the higher-scoring channel when ratio threshold not met", () => {
    const t = buildTimeline([
      frame(10, "mic", true, 0.5),
      frame(20, "system", true, 0.4),
    ]);
    const ch = attributeWord(
      { start: 0, end: 100, confidence: 1, text: "x", word_is_final: true },
      t,
      params,
    );
    expect(ch).toBe("mic");
  });

  it("returns 'unknown' on an exact tie", () => {
    const t = buildTimeline([
      frame(10, "mic", true, 0.5),
      frame(20, "system", true, 0.5),
    ]);
    const ch = attributeWord(
      { start: 0, end: 100, confidence: 1, text: "x", word_is_final: true },
      t,
      params,
    );
    expect(ch).toBe("unknown");
  });

  it("ignores inactive frames", () => {
    const t = buildTimeline([
      frame(10, "mic", false, 0.9),
      frame(20, "system", true, 0.1),
    ]);
    const ch = attributeWord(
      { start: 0, end: 100, confidence: 1, text: "x", word_is_final: true },
      t,
      params,
    );
    expect(ch).toBe("system");
  });

  it("ignores frames outside the [start, end] window", () => {
    const t = buildTimeline([
      frame(10, "system", true),
      frame(150, "mic", true),
      frame(500, "system", true),
    ]);
    const ch = attributeWord(
      { start: 100, end: 200, confidence: 1, text: "x", word_is_final: true },
      t,
      params,
    );
    expect(ch).toBe("mic");
  });
});

describe("rollUpTurnChannel", () => {
  function w(
    channel: string | undefined,
    start: number,
    end: number,
  ): StreamingWord {
    return {
      start,
      end,
      confidence: 1,
      text: "x",
      word_is_final: true,
      channel,
    };
  }

  it("returns 'unknown' for an empty word list", () => {
    expect(rollUpTurnChannel([])).toBe("unknown");
  });

  it("returns 'unknown' when all words are unknown", () => {
    expect(rollUpTurnChannel([w("unknown", 0, 100)])).toBe("unknown");
  });

  it("returns 'unknown' when all words are missing a channel", () => {
    expect(rollUpTurnChannel([w(undefined, 0, 100)])).toBe("unknown");
  });

  it("returns the duration-dominant channel", () => {
    expect(
      rollUpTurnChannel([w("mic", 0, 1000), w("system", 1000, 1100)]),
    ).toBe("mic");
  });

  it("returns 'unknown' on equal mic/system durations", () => {
    expect(rollUpTurnChannel([w("mic", 0, 500), w("system", 500, 1000)])).toBe(
      "unknown",
    );
  });

  it("ignores unknown-channel words in the rollup vote", () => {
    expect(
      rollUpTurnChannel([w("unknown", 0, 10_000), w("mic", 10_000, 10_200)]),
    ).toBe("mic");
  });
});

describe("attributeTurn", () => {
  it("mutates the turn in place: sets channel on each word and rolls up", () => {
    const t = buildTimeline([
      frame(10, "mic", true),
      frame(150, "system", true),
    ]);
    const turn: TurnEvent = {
      type: "Turn",
      turn_order: 1,
      turn_is_formatted: false,
      end_of_turn: true,
      transcript: "hi there",
      end_of_turn_confidence: 0.9,
      speaker_label: "A",
      words: [
        {
          start: 0,
          end: 100,
          confidence: 1,
          text: "hi",
          word_is_final: true,
          speaker: "A",
        },
        {
          start: 100,
          end: 200,
          confidence: 1,
          text: "there",
          word_is_final: true,
          speaker: "A",
        },
      ],
    };
    attributeTurn(turn, t, { dominanceRatio: 4 });
    expect(turn.speaker_label).toBe("A");
    expect(turn.words[0].speaker).toBe("A");
    expect(turn.words[0].channel).toBe("mic");
    expect(turn.words[1].channel).toBe("system");
    expect(turn.channel).toBe("unknown"); // equal duration → tie → unknown
  });
});

describe("VadTimeline window behavior", () => {
  it("drops frames outside the rolling window", () => {
    const t = new VadTimeline(100);
    t.pushFrame(frame(0, "mic", true));
    t.pushFrame(frame(50, "mic", true));
    t.pushFrame(frame(150, "mic", true));
    t.pushFrame(frame(200, "system", true));
    const inWindow = t.framesInWindow(0, 1000);
    expect(inWindow.map((f) => f.ts)).toEqual([150, 200]);
  });

  it("keeps everything inside the rolling window", () => {
    const t = new VadTimeline(1000);
    t.pushFrame(frame(0, "mic", true));
    t.pushFrame(frame(500, "mic", true));
    t.pushFrame(frame(900, "mic", true));
    const inWindow = t.framesInWindow(0, 1000);
    expect(inWindow.length).toBe(3);
  });

  it("inserts out-of-order frames in timestamp order so windows stay correct", () => {
    const t = new VadTimeline(60_000);
    // A late frame (ts=100) arrives after the real later frames. It must slot
    // in before them instead of blocking the ordered window scan.
    t.pushFrame(frame(200, "mic", true, 0.5));
    t.pushFrame(frame(300, "system", true, 0.5));
    const accepted = t.pushFrame(frame(100, "mic", true, 0.5));
    expect(accepted).toBe(true);
    expect(t.framesInWindow(0, 1000).map((f) => f.ts)).toEqual([100, 200, 300]);
    // The late frame must not short-circuit the scan: a window past it still
    // sees the newer frames (regression for "empty window behind a late frame").
    expect(t.framesInWindow(150, 350).map((f) => f.ts)).toEqual([200, 300]);
  });

  it("keeps ordered inserts correct after the backing store is compacted", () => {
    // A small window forces the head offset past the compaction threshold.
    const t = new VadTimeline(10);
    for (let ts = 0; ts < 5_000; ts += 10) {
      t.pushFrame(frame(ts, "mic", true));
    }
    // The store has been compacted (head reset to 0 over a fresh array); a
    // late insert must still land in order without resurrecting dead frames.
    const all = t.framesInWindow(0, 100_000);
    expect(all.length).toBeGreaterThan(0);
    const lateTs = all[0].ts + 5;
    expect(t.pushFrame(frame(lateTs, "system", true))).toBe(true);
    const timestamps = t.framesInWindow(0, 100_000).map((f) => f.ts);
    const sorted = [...timestamps].sort((a, b) => a - b);
    expect(timestamps).toEqual(sorted);
  });

  it("drops frames older than the confirmed position and prunes them", () => {
    const t = new VadTimeline(60_000);
    t.pushFrame(frame(100, "mic", true));
    t.pushFrame(frame(200, "mic", true));
    t.confirmPosition(200);
    expect(t.getConfirmedTs()).toBe(200);
    // Stale re-delivery of an old frame: rejected.
    expect(t.pushFrame(frame(150, "system", true))).toBe(false);
    // New frames still land.
    expect(t.pushFrame(frame(300, "system", true))).toBe(true);
    // Frames strictly older than the mark are pruned; the frame at the mark
    // (ts === confirmedTs) is retained so boundary windows stay idempotent.
    expect(t.framesInWindow(0, 1000).map((f) => f.ts)).toEqual([200, 300]);
  });

  it("rejects malformed and non-finite frames", () => {
    const t = new VadTimeline(60_000);
    expect(t.pushFrame(frame(NaN, "mic", true))).toBe(false);
    expect(
      t.pushFrame({ ts: 10, channel: "mic", active: true, rms: NaN }),
    ).toBe(false);
    expect(t.pushFrame({ ts: 10, channel: "", active: true, rms: 0.5 })).toBe(
      false,
    );
    expect(t.framesInWindow(0, 1000)).toHaveLength(0);
  });

  it("round-trips ordered frames and the confirmed position via snapshot/restore", () => {
    const t = new VadTimeline(1000);
    t.pushFrame(frame(100, "mic", true));
    t.pushFrame(frame(300, "system", true));
    t.confirmPosition(100);
    const archive = t.snapshot();

    const restored = new VadTimeline(1000);
    expect(restored.restore(archive)).toBe(true);
    expect(restored.getConfirmedTs()).toBe(100);
    expect(restored.framesInWindow(0, 1000).map((f) => f.ts)).toEqual([
      100, 300,
    ]);
    // The watermark survives restore: old frames stay rejected.
    expect(restored.pushFrame(frame(50, "mic", true))).toBe(false);
  });

  it("rejects corrupt snapshots without mutating the live timeline", () => {
    const t = new VadTimeline(1000);
    t.pushFrame(frame(100, "mic", true));

    expect(t.restore({ windowMs: 2000, frames: [], confirmedTs: 0 })).toBe(
      false,
    );
    expect(
      t.restore({
        windowMs: 1000,
        frames: [{ ts: 50, channel: "mic", active: true, rms: 0.5 }],
        confirmedTs: 100,
      }),
    ).toBe(false);
    expect(
      t.restore({
        windowMs: 1000,
        frames: [{ ts: NaN, channel: "mic", active: true, rms: 0.5 }],
        confirmedTs: 0,
      }),
    ).toBe(false);

    // Live state is untouched.
    expect(t.framesInWindow(0, 1000).map((f) => f.ts)).toEqual([100]);
  });
});
