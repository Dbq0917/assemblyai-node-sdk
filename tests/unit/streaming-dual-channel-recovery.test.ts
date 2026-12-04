jest.mock("ws", () => require("./mocks/ws"));

import WS from "jest-websocket-mock";
import fetchMock from "jest-fetch-mock";
import {
  DualChannelSnapshot,
  EnergyVad,
  StreamingTranscriber,
  TurnEvent,
} from "../../src";

fetchMock.enableMocks();

const websocketBaseUrl = "wss://localhost:4242/v3/ws";

const sessionBeginsMessage = {
  type: "Begin",
  id: "abc",
  expires_at: 1,
};

const sessionTerminatedMessage = {
  type: "Termination",
};

async function connect(rt: StreamingTranscriber, server: WS): Promise<void> {
  const p = rt.connect();
  await server.connected;
  server.send(JSON.stringify(sessionBeginsMessage));
  await p;
}

async function teardown(rt: StreamingTranscriber, server: WS): Promise<void> {
  const p = rt.close();
  server.send(JSON.stringify(sessionTerminatedMessage));
  await p;
  await server.closed;
  WS.clean();
}

function loudPcm(samples: number, amplitude = 20_000): ArrayBuffer {
  const buf = new Int16Array(samples);
  for (let i = 0; i < samples; i++) {
    buf[i] = i % 2 === 0 ? amplitude : -amplitude;
  }
  return buf.buffer;
}

function silentPcm(samples: number): ArrayBuffer {
  return new Int16Array(samples).buffer;
}

function makeTurn(turnOrder: number, start = 20, end = 200): TurnEvent {
  return {
    type: "Turn",
    turn_order: turnOrder,
    turn_is_formatted: false,
    end_of_turn: true,
    transcript: "hello",
    end_of_turn_confidence: 0.9,
    speaker_label: "A",
    words: [
      {
        start,
        end,
        confidence: 1,
        text: "hello",
        word_is_final: true,
        speaker: "A",
      },
    ],
  };
}

function makeTranscriber(): StreamingTranscriber {
  return new StreamingTranscriber({
    websocketBaseUrl,
    token: "t",
    sampleRate: 16_000,
    speechModel: "u3-rt-pro",
    channels: [{ name: "mic" }, { name: "system" }],
  });
}

describe("dual-channel turn confirmation and replay", () => {
  let server: WS;
  let rt: StreamingTranscriber;

  beforeEach(async () => {
    server = new WS(websocketBaseUrl);
    rt = makeTranscriber();
    await connect(rt, server);
  });

  afterEach(async () => {
    await teardown(rt, server);
  });

  it("attributes a turn once and drops a replayed turn_order without re-emitting", async () => {
    const received: TurnEvent[] = [];
    rt.on("turn", (t) => received.push(t));

    for (let i = 0; i < 10; i++) {
      rt.sendAudio(loudPcm(320), { channel: "mic" });
      rt.sendAudio(silentPcm(320), { channel: "system" });
    }

    server.send(JSON.stringify(makeTurn(1)));
    expect(received).toHaveLength(1);
    expect(received[0].words[0].channel).toBe("mic");

    // Server replays the same turn (e.g. after a reconnect over a new window).
    // It must be dropped: no second event and no re-attribution.
    const replayed = makeTurn(1);
    replayed.words[0].channel = "system";
    server.send(JSON.stringify(replayed));
    expect(received).toHaveLength(1);
    expect(received[0].words[0].channel).toBe("mic");

    // A genuinely new turn still flows.
    server.send(JSON.stringify(makeTurn(2, 300, 480)));
    expect(received).toHaveLength(2);
  });

  it("keeps emitting partial revisions of the same in-progress turn", async () => {
    const received: TurnEvent[] = [];
    rt.on("turn", (t) => received.push(t));

    const partial = makeTurn(1);
    partial.end_of_turn = false;
    server.send(JSON.stringify(partial));
    server.send(JSON.stringify(partial));
    expect(received).toHaveLength(2);

    server.send(JSON.stringify(makeTurn(1)));
    expect(received).toHaveLength(3);

    // Once finalized, a replay is dropped.
    server.send(JSON.stringify(makeTurn(1)));
    expect(received).toHaveLength(3);
  });
});

describe("dual-channel frame ordering", () => {
  let server: WS;
  let rt: StreamingTranscriber;

  beforeEach(async () => {
    server = new WS(websocketBaseUrl);
    rt = makeTranscriber();
    await connect(rt, server);
  });

  afterEach(async () => {
    await teardown(rt, server);
  });

  it("keeps later window queries working when an old frame arrives late", async () => {
    const received: TurnEvent[] = [];
    rt.on("turn", (t) => received.push(t));

    // Drive ~200ms of loud mic audio first (frames at 20..200ms).
    for (let i = 0; i < 10; i++) {
      rt.sendAudio(loudPcm(320), { channel: "mic" });
      rt.sendAudio(silentPcm(320), { channel: "system" });
    }

    // A late/duplicate mic frame with an old timestamp injected directly into
    // the timeline must slot in order, not block newer frames.
    const timeline = (
      rt as unknown as { timeline: { pushFrame(f: unknown): boolean } }
    ).timeline;
    const accepted = timeline.pushFrame({
      ts: 30,
      channel: "system",
      active: true,
      rms: 0.4,
    });
    expect(accepted).toBe(true);

    // A turn covering the later frames still attributes to mic — the window
    // scan must not be short-circuited by the late frame.
    server.send(JSON.stringify(makeTurn(1, 120, 200)));
    expect(received).toHaveLength(1);
    expect(received[0].words[0].channel).toBe("mic");
  });

  it("drops frames older than the confirmed position after a turn finalizes", async () => {
    for (let i = 0; i < 10; i++) {
      rt.sendAudio(loudPcm(320), { channel: "mic" });
      rt.sendAudio(silentPcm(320), { channel: "system" });
    }
    server.send(JSON.stringify(makeTurn(1, 20, 200)));

    const timeline = (
      rt as unknown as {
        timeline: {
          pushFrame(f: unknown): boolean;
          getConfirmedTs(): number;
        };
      }
    ).timeline;
    // Mark advances to the last word's START (20), not its end (200).
    expect(timeline.getConfirmedTs()).toBe(20);
    expect(
      timeline.pushFrame({
        ts: 50,
        channel: "mic",
        active: true,
        rms: 0.5,
      }),
    ).toBe(true);
    // A genuinely stale frame before the mark is still rejected.
    expect(
      timeline.pushFrame({ ts: 10, channel: "mic", active: true, rms: 0.5 }),
    ).toBe(false);
  });
});

describe("dual-channel snapshot and recovery", () => {
  beforeEach(() => {
    WS.clean();
  });

  afterEach(() => {
    WS.clean();
  });

  it("rehydrates frames, position, turn ledger and per-channel noise floors", async () => {
    const serverA = new WS(websocketBaseUrl);
    const rt = makeTranscriber();
    await connect(rt, serverA);

    const received: TurnEvent[] = [];
    rt.on("turn", (t) => received.push(t));

    // Adapt both VADs and build up timeline/mix state.
    for (let i = 0; i < 10; i++) {
      rt.sendAudio(loudPcm(320), { channel: "mic" });
      rt.sendAudio(silentPcm(320), { channel: "system" });
    }
    serverA.send(JSON.stringify(makeTurn(1, 20, 200)));
    expect(received).toHaveLength(1);

    const snapshot = rt.captureDualChannelSnapshot();
    expect(snapshot).toBeDefined();
    expect(snapshot!.version).toBe(1);
    expect(snapshot!.confirmedTurnOrders).toEqual([1]);
    expect(snapshot!.timeline.confirmedTs).toBe(20);
    expect(snapshot!.channels).toHaveLength(2);
    expect(snapshot!.channels.map((c) => c.name).sort()).toEqual([
      "mic",
      "system",
    ]);
    // JSON round trip: archives are meant to be persisted anywhere.
    const persisted = JSON.parse(
      JSON.stringify(snapshot),
    ) as DualChannelSnapshot;

    // Drop the old socket and connect a replacement.
    await teardown(rt, serverA);
    const serverB = new WS(websocketBaseUrl);
    await connect(rt, serverB);

    // close() clears listeners by design; recovery callers re-register.
    rt.on("turn", (t) => received.push(t));

    const ok = rt.restoreDualChannelState(persisted);
    expect(ok).toBe(true);

    // The replayed turn 1 is ignored thanks to the restored ledger.
    const replayed = makeTurn(1);
    serverB.send(JSON.stringify(replayed));
    expect(received).toHaveLength(1);

    // Feed fresh mic audio on the new connection. Restored counters and
    // pending mix samples keep stream time continuous, so the new frames
    // continue directly after the pre-drop frames — no position recompute.
    for (let i = 0; i < 10; i++) {
      rt.sendAudio(loudPcm(320), { channel: "mic" });
      rt.sendAudio(silentPcm(320), { channel: "system" });
    }
    await new Promise((resolve) => setTimeout(resolve, 80));

    // New turn 2 flows and still attributes against restored mic evidence.
    serverB.send(JSON.stringify(makeTurn(2, 220, 400)));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(received).toHaveLength(2);
    expect(received[1].words[0].channel).toBe("mic");

    // The confirmed position and ledger carry the second turn too.
    const snapshot2 = rt.captureDualChannelSnapshot()!;
    expect(snapshot2.timeline.confirmedTs).toBe(220);
    expect(snapshot2.confirmedTurnOrders.sort()).toEqual([1, 2]);

    await teardown(rt, serverB);
  });

  it("preserves the adapted noise floor instead of resetting it", async () => {
    const server = new WS(websocketBaseUrl);
    const rt = new StreamingTranscriber({
      websocketBaseUrl,
      token: "t",
      sampleRate: 16_000,
      speechModel: "u3-rt-pro",
      channels: [{ name: "mic" }, { name: "system" }],
      channelAttribution: {
        createVad: () =>
          new EnergyVad({ initialNoiseFloor: 1e-4, hangoverFrames: 0 }),
      },
    });
    await connect(rt, server);

    const vads = (rt as unknown as { channelVads: Map<string, EnergyVad> })
      .channelVads;
    const micVad = vads.get("mic")!;
    for (let i = 0; i < 30; i++) {
      rt.sendAudio(silentPcm(320), { channel: "mic" });
      rt.sendAudio(silentPcm(320), { channel: "system" });
    }
    const adaptedFloor = (micVad as unknown as { noiseFloor: number })
      .noiseFloor;

    const snapshot = rt.captureDualChannelSnapshot()!;
    const micArchive = snapshot.channels.find((c) => c.name === "mic")!;
    expect(micArchive.vadState).toEqual({
      noiseFloor: adaptedFloor,
      hangoverRemaining: expect.any(Number),
    });

    await teardown(rt, server);
    const serverB = new WS(websocketBaseUrl);
    await connect(rt, serverB);
    expect(rt.restoreDualChannelState(snapshot)).toBe(true);

    const restoredVad = (
      rt as unknown as { channelVads: Map<string, EnergyVad> }
    ).channelVads.get("mic")!;
    expect((restoredVad as unknown as { noiseFloor: number }).noiseFloor).toBe(
      adaptedFloor,
    );

    await teardown(rt, serverB);
  });

  it("rejects a corrupt archive without wedging the running detector", async () => {
    const server = new WS(websocketBaseUrl);
    const rt = makeTranscriber();
    await connect(rt, server);

    for (let i = 0; i < 10; i++) {
      rt.sendAudio(loudPcm(320), { channel: "mic" });
      rt.sendAudio(silentPcm(320), { channel: "system" });
    }
    const goodSnapshot = rt.captureDualChannelSnapshot()!;

    const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});

    // Corrupt the VAD payload with a NaN floor.
    const corrupt = JSON.parse(
      JSON.stringify(goodSnapshot),
    ) as DualChannelSnapshot;
    corrupt.channels[0].vadState = { noiseFloor: NaN, hangoverRemaining: 0 };
    expect(rt.restoreDualChannelState(corrupt)).toBe(false);

    // Wrong window, wrong version, and a null archive are all rejected too.
    const wrongWindow = JSON.parse(
      JSON.stringify(goodSnapshot),
    ) as DualChannelSnapshot;
    wrongWindow.timeline.windowMs = 999;
    expect(rt.restoreDualChannelState(wrongWindow)).toBe(false);

    const wrongVersion = JSON.parse(
      JSON.stringify(goodSnapshot),
    ) as DualChannelSnapshot;
    (wrongVersion as { version: number }).version = 2;
    expect(rt.restoreDualChannelState(wrongVersion)).toBe(false);

    expect(
      rt.restoreDualChannelState(null as unknown as DualChannelSnapshot),
    ).toBe(false);
    warnSpy.mockRestore();

    // Detector still works: a fresh turn attributes correctly.
    const received: TurnEvent[] = [];
    rt.on("turn", (t) => received.push(t));
    server.send(JSON.stringify(makeTurn(1, 20, 200)));
    expect(received).toHaveLength(1);
    expect(received[0].words[0].channel).toBe("mic");

    // A valid archive still applies after the rejected ones.
    expect(rt.restoreDualChannelState(goodSnapshot)).toBe(true);

    await teardown(rt, server);
  });

  it("returns undefined for snapshot in single-channel mode", () => {
    const rt = new StreamingTranscriber({
      websocketBaseUrl,
      token: "t",
      sampleRate: 16_000,
    });
    expect(rt.captureDualChannelSnapshot()).toBeUndefined();
    expect(rt.restoreDualChannelState({} as DualChannelSnapshot)).toBe(false);
  });
});
