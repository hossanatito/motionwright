// Which decoder a video really used, from the browser's own account of its players: the "Media"
// events of the DevTools protocol. It tells only of players made while somebody listened.

/** One event, as the protocol gives it. */
export interface PlayerEvent {
  /** Without "Media." in front. */
  event: string;
  /** Its parameters, in JSON. */
  data: string;
}

export interface Decoder {
  /** The browser's name for it, such as D3D11VideoDecoder or FFmpegVideoDecoder. */
  name: string;
  /** Whether it is the computer's own, so usually part of the graphics chip. Null when the browser did not say. */
  hardware: boolean | null;
  /** Those the same player used before. */
  earlier: string[];
  errors: string[];
}

interface Player {
  loadedAt: number;
  url: string;
  names: string[];
  hardware: boolean | null;
  errors: string[];
}

function parse(data: string): any {
  try {
    return JSON.parse(data);
  } catch {
    return {};
  }
}

/** The decoder of the newest player of the file whose address ends in `file`, or null when that is not known. */
export function decoderOf(events: PlayerEvent[], file: string): Decoder | null {
  const players = new Map<string, Player>();
  for (const { event, data } of events) {
    const { playerId, events: happened, properties, errors } = parse(data);
    if (typeof playerId !== "string") continue;
    let player = players.get(playerId);
    if (!player) players.set(playerId, (player = { loadedAt: 0, url: "", names: [], hardware: null, errors: [] }));
    if (event === "playerEventsAdded") {
      for (const { timestamp, value } of happened ?? []) {
        const { event: what, url } = parse(value);
        if (what === "kLoad") [player.loadedAt, player.url] = [timestamp, String(url)];
      }
    } else if (event === "playerPropertiesChanged") {
      for (const { name, value } of properties ?? []) {
        if (name === "kVideoDecoderName" && value !== player.names.at(-1)) player.names.push(String(value));
        if (name === "kIsPlatformVideoDecoder") player.hardware = value === "true";
      }
    } else if (event === "playerErrorsRaised") {
      for (const { errorType, code } of errors ?? []) if (player.errors.length < 5) player.errors.push(`${errorType} ${code}`);
    }
  }
  const newest = [...players.values()].filter(({ url }) => url.endsWith(`/${file}`)).sort((a, b) => b.loadedAt - a.loadedAt)[0];
  const name = newest?.names.at(-1);
  return newest && name !== undefined ? { name, hardware: newest.hardware, earlier: newest.names.slice(0, -1), errors: newest.errors } : null;
}
