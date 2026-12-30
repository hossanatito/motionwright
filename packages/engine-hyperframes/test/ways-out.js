// A page's ways out to the network, for network.test.ts. `out` is the host and port to reach, or a
// name to have looked up. This is put into pages as it is.

const calls = [];
const add = (tag, all) => {
  const one = Object.assign(document.createElement(tag), all);
  document.head.append(one);
  return one;
};
const work = (code) => new Worker(URL.createObjectURL(new Blob([code])));
const offer = async (call) => {
  calls.push(call);
  call.createDataChannel("x");
  await call.setLocalDescription(await call.createOffer());
};
/** Calls through a server, which has to be asked first for the way to it. */
const callBy = (urls) => {
  const iceServers = [{ urls, username: "a", credential: "b" }];
  return offer(new RTCPeerConnection({ iceServers }));
};
/** Calls someone who is said to be at that place. */
const callTo = async (place) => {
  const [call, other] = [new RTCPeerConnection(), new RTCPeerConnection()];
  calls.push(other);
  await offer(call);
  await other.setRemoteDescription(call.localDescription);
  await other.setLocalDescription(await other.createAnswer());
  await call.setRemoteDescription(other.localDescription);
  await call.addIceCandidate({ candidate: `candidate:1 1 ${place}`, sdpMid: "0" });
};
const apart = (out) => out.replace(":", " ");

const WAYS = {
  // To a listener for connections.
  fetch: (out) => fetch(`http://${out}/`, { mode: "no-cors" }),
  image: (out) => {
    new Image().src = `http://${out}/a.png`;
  },
  beacon: (out) => navigator.sendBeacon(`http://${out}/`, "x"),
  webSocket: (out) => new WebSocket(`ws://${out}/`),
  eventSource: (out) => new EventSource(`http://${out}/`),
  module: (out) => add("script", { type: "module", src: `http://${out}/a.js` }),
  styleSheet: (out) => add("link", { rel: "stylesheet", href: `http://${out}/a.css` }),
  font: (out) => new FontFace("x", `url(http://${out}/a.woff2)`).load(),
  video: (out) => add("video", { src: `http://${out}/a.mp4` }),
  frame: (out) => document.documentElement.append(add("iframe", { src: `http://${out}/` })),
  preconnect: (out) => add("link", { rel: "preconnect", href: `http://${out}/` }),
  prefetch: (out) => add("link", { rel: "prefetch", href: `http://${out}/` }),
  preload: (out) => add("link", { rel: "preload", as: "image", href: `http://${out}/a.png` }),
  modulePreload: (out) => add("link", { rel: "modulepreload", href: `http://${out}/a.js` }),
  speculation: (out) =>
    add("script", {
      type: "speculationrules",
      text: JSON.stringify({ prefetch: [{ urls: [`https://${out}/`], eagerness: "immediate" }] }),
    }),
  workerFetch: (out) => work(`fetch("http://${out}/", { mode: "no-cors" })`),
  workerSocket: (out) => work(`new WebSocket("ws://${out}/")`),
  workerImport: (out) => work(`importScripts("http://${out}/")`),
  webRtcTcp: (out) => callBy(`turn:${out}?transport=tcp`),
  webRtcTls: (out) => callBy(`turns:${out}?transport=tcp`),
  webRtcPeerTcp: (out) => callTo(`tcp 1518280447 ${apart(out)} typ host tcptype passive`),
  popUp: (out) => open(`http://${out}/`),
  form: (out) => {
    const form = add("form", { action: `http://${out}/`, method: "post", target: "_blank" });
    form.submit();
  },
  ping: (out) => add("a", { href: "#", ping: `http://${out}/` }).click(),
  leave: (out) => {
    location.href = `http://${out}/`;
  },

  // To a listener for packets.
  webTransport: (out) => new WebTransport(`https://${out}/`).ready,
  webRtcUdp: (out) => callBy(`stun:${out}`),
  webRtcTurn: (out) => callBy(`turn:${out}`),
  webRtcPeerUdp: (out) => callTo(`udp 2122260223 ${apart(out)} typ host`),

  // To whoever is asked for a name.
  nameInFetch: (out) => fetch(`http://${out}/`, { mode: "no-cors" }),
  nameInPreconnect: (out) => add("link", { rel: "preconnect", href: `http://${out}/` }),
  nameInDnsPrefetch: (out) => add("link", { rel: "dns-prefetch", href: `http://${out}/` }),
  nameInStun: (out) => callBy(`stun:${out}:3478`),
  nameInTurn: (out) => callBy(`turn:${out}:3478?transport=tcp`),
  nameInPeer: (out) => callTo(`udp 2122260223 ${out} 3478 typ host`),
};

/** What WebRTC tells the page of where this computer is: the first of it, or that it has none. */
globalThis.addresses = async () => {
  const call = new RTCPeerConnection();
  const told = [];
  const isOver = new Promise((done) => {
    call.onicecandidate = ({ candidate }) => {
      if (candidate) told.push(candidate.candidate);
      done();
    };
  });
  await offer(call);
  await isOver;
  const stats = [...(await call.getStats()).values()].map((one) => one.address ?? one.ip);
  return [...told, call.localDescription.sdp, ...stats].join("\n");
};

/** Tries each of these pairs of a way and a place. That one fails must not stop the page. */
globalThis.tryWays = (tries) => {
  for (const [way, out] of tries) {
    Promise.resolve(out)
      .then(WAYS[way])
      .catch(() => {});
  }
};
