import audioApiSource from "../../../api/audio.ts?raw";
import transcribeApiSource from "../../../api/transcribe.ts?raw";
import bufferedStreamSource from "../../../transcribe/buffered-stream.ts?raw";
import { connectTranscribeWebSocket } from "../../../api/transcribe.js";
import {
  InstrumentedWebSocket,
  type ConnectionStatus,
} from "../../../transport/instrumented-websocket.js";
import audioEncoderSource from "../../../audio/audio-encoder.ts?raw";
import { type AudioStream, openAudioStream } from "../../../audio/audio-source.js";
import micStreamSource from "../../../audio/mic-stream.ts?raw";
import rawPcm16ProcessorSource from "../../../audio/rawPcm16Processor.js?raw";
import { extractRegion } from "../../../shared/codeExtract.js";
import { initPageChrome } from "../../../shared/page-chrome.js";
import { saveTranscriptItems } from "../../../shared/storage.js";
import { TranscriptionSession } from "../../../transcribe/transcription-session.js";
import sessionSource from "../../../transcribe/transcription-session.ts?raw";
import clientSource from "../../../transport/client.ts?raw";
import {
  addWsMessage,
  initAudioEncodingSelect,
  readAudioEncodingSelection,
  readAudioSourceSelection,
  renderCodeSnippets,
  renderTranscript,
  setDisconnectedState,
  setLatencyState,
  setLoadingState,
  setReconnectedState,
  setRecordingState,
  setStartState,
  startBufferVisualization,
  stopBufferVisualization,
  switchWsTab,
  updateTranscriptStats,
  updateWsStatus,
} from "./transcribe.render.js";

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
    file: "api/transcribe.ts",
    source: transcribeApiSource,
    region: "transcribe-messages",
  },
  {
    title: "6. Describe the audio format & pack audio into binary frames",
    file: "api/audio.ts",
    source: audioApiSource,
    region: "audio-wire-format",
  },
  {
    title: "7. Receive transcript items & detect completion",
    file: "transcribe/transcription-session.ts",
    source: sessionSource,
    region: "receive-transcript",
  },
  {
    title: "8. Buffer & replay on reconnect",
    file: "transcribe/buffered-stream.ts",
    source: bufferedStreamSource,
    region: "buffered-audio-stream",
  },
];

const SIMULATED_ACK_LATENCY_MS = 10_000;

let session: TranscriptionSession | null = null;
let audio: AudioStream | null = null;
let finalizing = false;
let latencyActive = false;
let receiveLatencyMs = 0;
let latencySpikeTimer: ReturnType<typeof setTimeout> | null = null;
let simulatedDisconnect = false;

function main(): void {
  initPageChrome();
  setStartState();
  void initAudioEncodingSelect();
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
  windowHandlers.startTranscribing = startTranscribing;
  windowHandlers.stopTranscribing = stopTranscribing;
  windowHandlers.simulateDisconnect = simulateDisconnect;
  windowHandlers.simulateReconnect = simulateReconnect;
  windowHandlers.simulateHighLatency = simulateHighLatency;
}

main();

// One session for the whole page: Start/Stop continue the same transcription — the
// timeline and accumulated transcript carry over. Reload the page to start fresh.
function getSession(): TranscriptionSession {
  if (session) {
    return session;
  }
  const transcriptionSession = new TranscriptionSession(async () => {
    const socket = new InstrumentedWebSocket(
      connectTranscribeWebSocket,
      addWsMessage,
      reportWsStatus,
      () => receiveLatencyMs,
    );
    await socket.open();
    return socket;
  });
  transcriptionSession.onTranscriptItem(() => {
    renderTranscript(transcriptionSession.items());
    updateTranscriptStats(transcriptionSession.items());
  });
  transcriptionSession.onClose(handleSocketClosed);
  session = transcriptionSession;
  return transcriptionSession;
}

export async function startTranscribing(): Promise<void> {
  setLoadingState();
  try {
    const audioSource = readAudioSourceSelection();
    switchWsTab("key");
    resetLatencySpike();
    simulatedDisconnect = false;
    const transcriptionSession = getSession();
    await transcriptionSession.start(readAudioEncodingSelection());
    setRecordingState(audioSource === "wav-file");
    startBufferVisualization(() => transcriptionSession.getBufferStatistics());
    audio = await openAudioStream(audioSource, (pcm) =>
      transcriptionSession.sendAudio(pcm),
    );
  } catch (error) {
    alert(error instanceof Error ? error.message : String(error));
    setStartState();
  }
}

function reportWsStatus(status: ConnectionStatus): void {
  updateWsStatus(status);
  if (status === "connected") {
    addWsMessage("system", "WebSocket connected");
  }
}

// Note: a real integration should inspect the close code (see the API docs).
function handleSocketClosed(code: number, reason: string): void {
  addWsMessage(
    "system",
    `WebSocket closed (code ${code}${reason ? `: ${reason}` : ""})`,
  );
  if (!audio || simulatedDisconnect) {
    return;
  }
  audio.stop();
  audio = null;
  stopBufferVisualization();
  resetLatencySpike();
  setStartState();
}

export async function stopTranscribing(): Promise<void> {
  if (session) {
    await finalize();
  }
}

// Graceful shutdown: stop audio, end the stream (END + await server close), then save.
async function finalize(): Promise<void> {
  const transcriptionSession = session;
  if (!transcriptionSession || finalizing) {
    return;
  }
  finalizing = true;
  resetLatencySpike();
  audio?.stop();
  audio = null;
  await transcriptionSession.stop();
  stopBufferVisualization();
  const items = transcriptionSession.items();
  if (items.length > 0) {
    saveTranscriptItems(items);
  }
  finalizing = false;
  setStartState();
  // The session is kept so the next Start continues the same transcript.
}

export function simulateDisconnect(): void {
  if (!session || !audio) {
    return;
  }
  simulatedDisconnect = true;
  setDisconnectedState();
  addWsMessage("system", "Connection lost — buffering audio locally");
  session.disconnect();
}

export async function simulateReconnect(): Promise<void> {
  if (!session || !audio) {
    return;
  }
  setReconnectedState();
  const { queued, inflight } = session.getBufferStatistics();
  addWsMessage("system", `Replaying ${queued + inflight} buffered packets`);
  await session.reconnect();
  simulatedDisconnect = false;
}

// A one-shot latency spike: hold incoming frames for a few seconds so ACKs back up
// and the in-flight window fills, then auto-recover so the backlog drains.
export function simulateHighLatency(): void {
  if (!audio || latencyActive) {
    return;
  }
  latencyActive = true;
  receiveLatencyMs = SIMULATED_ACK_LATENCY_MS;
  setLatencyState(true);
  latencySpikeTimer = setTimeout(() => {
    latencySpikeTimer = null;
    receiveLatencyMs = 0;
    setLatencyState(false);
    latencyActive = false;
  }, SIMULATED_ACK_LATENCY_MS);
}

function resetLatencySpike(): void {
  if (latencySpikeTimer !== null) {
    clearTimeout(latencySpikeTimer);
    latencySpikeTimer = null;
  }
  latencyActive = false;
  receiveLatencyMs = 0;
  setLatencyState(false);
}
