// How audio goes on the wire, shared by transcribe-ws and dictate-ws.

// Every audio source of this app produces mono PCM-16 at this rate. It is either
// streamed as-is, or encoded to Opus first.
export const AUDIO_SAMPLE_RATE_HZ = 16000;

export type AudioEncoding = "OPUS" | "PCM_S16LE";

// What an encoder hands over for one audio chunk: the bytes to stream, and how much
// audio they hold (an Opus packet is far smaller than the PCM it encodes).
export interface AudioPacket {
  bytes: Uint8Array;
  durationMs: number;
}

// #region audio-wire-format
// The `audio_format` of a CONFIG message. Opus packets carry no sample rate, and the
// server rejects one: it always decodes Opus at 16 kHz.
export function buildAudioFormat(encoding: AudioEncoding) {
  return encoding === "OPUS"
    ? { type: "OPUS" as const }
    : { type: "PCM_S16LE" as const, sample_rate: AUDIO_SAMPLE_RATE_HZ };
}

// With `binary_frame_format: "COMPACT"` in the CONFIG, each audio chunk is one binary
// WebSocket frame instead of an AUDIO_CHUNK JSON message with a base64 payload:
//   byte 0      index of the chunk's stream in the CONFIG's `streams`
//   bytes 1-4   seq_id, as a little-endian signed 32-bit integer
//   bytes 5+    the audio: PCM samples, or exactly one Opus packet
// CONFIG, END and everything the server sends remain JSON text frames.
const COMPACT_HEADER_BYTES = 5;

export function buildCompactAudioFrame(
  streamIndex: number,
  seqId: number,
  audio: Uint8Array,
): ArrayBuffer {
  const frame = new ArrayBuffer(COMPACT_HEADER_BYTES + audio.byteLength);
  const header = new DataView(frame);
  header.setUint8(0, streamIndex);
  header.setInt32(1, seqId, true);
  new Uint8Array(frame, COMPACT_HEADER_BYTES).set(audio);
  return frame;
}
// #endregion audio-wire-format

// The reverse of buildCompactAudioFrame, for the WebSocket log of the in-depth pages.
export function describeCompactAudioFrame(frame: ArrayBuffer): {
  streamIndex: number;
  seqId: number;
  audioBytes: number;
} {
  const header = new DataView(frame);
  return {
    streamIndex: header.getUint8(0),
    seqId: header.getInt32(1, true),
    audioBytes: frame.byteLength - COMPACT_HEADER_BYTES,
  };
}
