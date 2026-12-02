import type { AudioEncoding, AudioPacket } from "../../../api/audio.js";
import audioApiSource from "../../../api/audio.ts?raw";
import {
  type AsyncCorrection,
  type AudioChunkAck,
  buildDictateAudioFrame,
  buildDictateConfig,
  connectDictateWebSocket,
  DICTATE_END_MESSAGE,
  type DictatedText,
  type DictateServerMessage,
} from "../../../api/dictate.js";
import dictateApiSource from "../../../api/dictate.ts?raw";
import {
  type AudioPacketEncoder,
  createAudioPacketEncoder,
} from "../../../audio/audio-encoder.js";
import audioEncoderSource from "../../../audio/audio-encoder.ts?raw";
import { startMicrophoneStream } from "../../../audio/mic-stream.js";
import micStreamSource from "../../../audio/mic-stream.ts?raw";
import rawPcm16ProcessorSource from "../../../audio/rawPcm16Processor.js?raw";
import { extractRegion } from "../../../shared/codeExtract.js";
import { initPageChrome } from "../../../shared/page-chrome.js";
import clientSource from "../../../transport/client.ts?raw";
import {
  addWsMessage,
  appendDictatedText,
  applyDictationCorrection,
  clearNote,
  getNoteText,
  initAudioEncodingSelect,
  readAudioEncodingSelection,
  readLocaleSelection,
  renderCodeSnippets,
  renderLocaleOptions,
  resetLog,
  setIdleState,
  setLoadingState,
  setRecordingState,
  switchWsTab,
  updateWsStatus,
} from "./dictate.render.js";
import dictatePageSource from "./dictate.ts?raw";

// The "Code" tab is rendered from these real source regions — see #region markers.
const CODE_SNIPPETS = [
  {
    title: "1. Wire up the microphone stream",
    file: "audio/mic-stream.ts",
    source: micStreamSource,
    region: "microphone-stream",
  },
  {
    title: "2. Convert and chunk mic audio in the AudioWorklet",
    file: "audio/rawPcm16Processor.js",
    source: rawPcm16ProcessorSource,
    region: "pcm16-worklet",
  },
  {
    title: "3. Encode the PCM chunks to Opus packets",
    file: "audio/audio-encoder.ts",
    source: audioEncoderSource,
    region: "opus-encoder",
  },
  {
    title: "4. Open the socket with auth",
    file: "transport/client.ts",
    source: clientSource,
    region: "nabla-websocket",
  },
  {
    title: "5. Build the CONFIG message and the audio frames",
    file: "api/dictate.ts",
    source: dictateApiSource,
    region: "dictate-messages",
  },
  {
    title: "6. Describe the audio format & pack audio into binary frames",
    file: "api/audio.ts",
    source: audioApiSource,
    region: "audio-wire-format",
  },
  {
    title: "7. Receive DICTATED_TEXT & apply async corrections",
    file: "pages/in-depth/dictate/dictate.ts",
    source: dictatePageSource,
    region: "dictate-receive",
  },
  {
    title: "8. Pace sending with audio-chunk ACKs",
    file: "pages/in-depth/dictate/dictate.ts",
    source: dictatePageSource,
    region: "dictate-pacing",
  },
];

let socket: WebSocket | null = null;
let microphone: { stop: () => void } | null = null;
// Turns the microphone's PCM chunks into the packets to stream (Opus or PCM).
let encoder: AudioPacketEncoder | null = null;
let finalizing = false;

// After we send END the server flushes its remaining dictated texts and then closes
// the socket — that close is how we know everything has arrived. Re-armed per connection.
let serverClosed: Promise<void> = Promise.resolve();
let resolveServerClosed: () => void = () => {};

function armServerClosed(): void {
  serverClosed = new Promise<void>((resolve) => {
    resolveServerClosed = resolve;
  });
}

// #region dictate-pacing
// dictate-ws acknowledges audio chunks and accepts at most ~10s of un-acked audio
// before erroring. We send packets as the encoder produces them, but hold back once
// too much audio is outstanding and drain the backlog as ACKs arrive. (This is the
// lightweight version — the transcribe page shows full buffering + reconnect.)
// The limit is on the audio duration, not on a number of chunks: a PCM chunk holds
// 100 ms here, an Opus packet 60 ms.
const MAX_UNACKED_AUDIO_MS = 9_000; // just under the server's 10s limit
let nextSeqId = 0;
const pendingPackets: AudioPacket[] = []; // not sent yet
const unackedPackets: { seqId: number; durationMs: number }[] = []; // sent, awaiting an ACK
let unackedAudioMs = 0;

function resetPacing(): void {
  nextSeqId = 0;
  pendingPackets.length = 0;
  unackedPackets.length = 0;
  unackedAudioMs = 0;
}

function queueAudioPacket(packet: AudioPacket): void {
  pendingPackets.push(packet);
  drainPendingPackets();
}

function drainPendingPackets(): void {
  while (
    socket?.readyState === WebSocket.OPEN &&
    pendingPackets.length > 0 &&
    unackedAudioMs < MAX_UNACKED_AUDIO_MS
  ) {
    const { bytes, durationMs } = pendingPackets.shift()!;
    const seqId = nextSeqId++;
    const frame = buildDictateAudioFrame(seqId, bytes);
    socket.send(frame);
    addWsMessage("send", frame);
    unackedPackets.push({ seqId, durationMs });
    unackedAudioMs += durationMs;
  }
}

// ACKs are cumulative: ack_id acknowledges every chunk up to and including it.
function handleAck(ackId: number): void {
  while (unackedPackets.length > 0 && unackedPackets[0].seqId <= ackId) {
    unackedAudioMs -= unackedPackets.shift()!.durationMs;
  }
  drainPendingPackets();
}
// #endregion dictate-pacing

function main(): void {
  initPageChrome();
  renderLocaleOptions();
  void initAudioEncodingSelect();
  setIdleState();
  renderCodeSnippets(
    CODE_SNIPPETS.map((snippet) => ({
      title: snippet.title,
      label: `${snippet.file} · #region ${snippet.region}`,
      code: extractRegion(snippet.source, snippet.region),
    })),
  );
  exposePageHandlers();
}

function exposePageHandlers(): void {
  const windowHandlers = window as unknown as Record<string, unknown>;
  windowHandlers.switchWsTab = switchWsTab;
  windowHandlers.startDictation = startDictation;
  windowHandlers.pauseDictation = pauseDictation;
  windowHandlers.clearDictation = clearDictation;
}

main();

export async function startDictation(): Promise<void> {
  setLoadingState();
  try {
    const locale = readLocaleSelection();
    const audioEncoding = readAudioEncodingSelection();
    const noteText = getNoteText();
    resetLog();
    switchWsTab("key");
    resetPacing();
    // Microphone → encoder → pacing queue → socket.
    const audioEncoder = createAudioPacketEncoder(audioEncoding, queueAudioPacket);
    encoder = audioEncoder;
    microphone = await startMicrophoneStream((chunk) => audioEncoder.encode(chunk));
    updateWsStatus("connecting");
    socket = await connectDictateWebSocket();
    updateWsStatus("connected");
    addWsMessage("system", "WebSocket connected");
    armServerClosed();
    attachSocketHandlers();
    // send the config before sending any audio
    sendConfig(locale, noteText, audioEncoding);
    drainPendingPackets();
    setRecordingState();
  } catch (error) {
    alert(error instanceof Error ? error.message : String(error))
    microphone?.stop();
    microphone = null;
    closeEncoder();
    socket?.close();
    socket = null;
    setIdleState();
  }
}

// Graceful pause: stop the mic, tell the server we're done, then wait for it to flush
// the remaining dictated texts and close the socket. The note is kept so Start resumes it.
export async function pauseDictation(): Promise<void> {
  if (!socket || finalizing) {
    return;
  }
  finalizing = true;
  microphone?.stop();
  microphone = null;
  // The encoder may still hold the end of the audio: get it out before END.
  await encoder?.flush();
  closeEncoder();
  if (socket.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify(DICTATE_END_MESSAGE));
    addWsMessage("send", JSON.stringify(DICTATE_END_MESSAGE));
  }
  await serverClosed;
  socket = null;
  setIdleState();
  finalizing = false;
}

// Clear the note — this is how you start a fresh dictation (Clear, then Start).
export function clearDictation(): void {
  clearNote();
}

function closeEncoder(): void {
  encoder?.close();
  encoder = null;
}

function sendConfig(
  locale: Parameters<typeof buildDictateConfig>[0],
  noteText: string,
  audioEncoding: AudioEncoding,
): void {
  const config = buildDictateConfig(locale, noteText, audioEncoding);
  socket?.send(JSON.stringify(config));
  addWsMessage("send", JSON.stringify(config));
}

// #region dictate-receive
function attachSocketHandlers(): void {
  if (!socket) {
    return;
  }
  socket.onmessage = (event: MessageEvent<string>) => {
    const message = JSON.parse(event.data) as DictateServerMessage;
    addWsMessage("recv", event.data);
    if (message.type === "DICTATED_TEXT") {
      appendDictatedText((message as DictatedText).text);
    } else if (message.type === "ASYNC_CORRECTION") {
      const { suffix, replacement } = message as AsyncCorrection;
      applyDictationCorrection(suffix, replacement);
    } else if (message.type === "AUDIO_CHUNK_ACK") {
      handleAck((message as AudioChunkAck).ack_id);
    }
  };
  socket.onclose = () => {
    updateWsStatus("closed");
    addWsMessage("system", "WebSocket closed");
    resolveServerClosed();
    // Server-initiated close (e.g. silence timeout 83011) while still recording.
    if (!finalizing) {
      microphone?.stop();
      microphone = null;
      closeEncoder();
      socket = null;
      setIdleState();
    }
  };
}
// #endregion dictate-receive
