import { describe, expect, it } from "vitest";

import { decoderOf } from "./players.ts";

const load = (playerId: string, url: string, timestamp: number) => ({
  event: "playerEventsAdded",
  data: JSON.stringify({ playerId, events: [{ timestamp, value: JSON.stringify({ event: "kWebMediaPlayerCreated" }) }, { timestamp, value: JSON.stringify({ event: "kLoad", url }) }] }),
});
const uses = (playerId: string, name: string, platform: boolean) => ({
  event: "playerPropertiesChanged",
  data: JSON.stringify({ playerId, properties: [{ name: "kVideoDecoderName", value: name }, { name: "kIsPlatformVideoDecoder", value: String(platform) }] }),
});
const footage = "http://material.localhost/footage.mp4";

describe("decoderOf", () => {
  it("names the decoder of a file's player, and whether it is the computer's own", () => {
    const events = [load("a", footage, 1), uses("a", "D3D11VideoDecoder", true), load("b", "http://material.localhost/remotion.webm", 1), uses("b", "VpxVideoDecoder", false)];
    expect(decoderOf(events, "footage.mp4")).toEqual({ name: "D3D11VideoDecoder", hardware: true, earlier: [], errors: [] });
    expect(decoderOf(events, "remotion.webm")).toMatchObject({ name: "VpxVideoDecoder", hardware: false });
  });

  it("takes the newest player, because those of earlier runs may still be there", () => {
    const events = [load("new", footage, 9), uses("new", "FFmpegVideoDecoder", false), load("old", footage, 2), uses("old", "D3D11VideoDecoder", true)];
    expect(decoderOf(events, "footage.mp4")).toMatchObject({ name: "FFmpegVideoDecoder", hardware: false, earlier: [] });
  });

  it("notes a change of decoder on the way, and errors", () => {
    const failed = { event: "playerErrorsRaised", data: JSON.stringify({ playerId: "a", errors: [{ errorType: "DecoderStatus", code: 7, stack: [], cause: [], data: {} }] }) };
    const events = [load("a", footage, 1), uses("a", "D3D11VideoDecoder", true), uses("a", "D3D11VideoDecoder", true), failed, uses("a", "FFmpegVideoDecoder", false)];
    expect(decoderOf(events, "footage.mp4")).toEqual({ name: "FFmpegVideoDecoder", hardware: false, earlier: ["D3D11VideoDecoder"], errors: ["DecoderStatus 7"] });
  });

  it("knows nothing when nothing was said", () => {
    expect(decoderOf([], "footage.mp4")).toBeNull();
    expect(decoderOf([load("a", footage, 1)], "footage.mp4")).toBeNull();
    expect(decoderOf([{ event: "playerPropertiesChanged", data: "not JSON" }], "footage.mp4")).toBeNull();
    // Only the name: whether it is the computer's own is then unknown, and unknown is not software.
    const nameOnly = { event: "playerPropertiesChanged", data: JSON.stringify({ playerId: "a", properties: [{ name: "kVideoDecoderName", value: "Some" }] }) };
    expect(decoderOf([load("a", footage, 1), nameOnly], "footage.mp4")).toMatchObject({ name: "Some", hardware: null });
  });
});
