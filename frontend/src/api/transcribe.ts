import {
  type AudioEncoding,
  buildAudioFormat,
  buildCompactAudioFrame,
} from "./audio.js";
import { nablaWebSocket } from "../transport/client.js";

export type Speaker =
  | "DOCTOR"
  | "PATIENT"
  | "ACCOMPANYING_PERSON"
  | "UNSPECIFIED";

export interface TranscriptItem {
  id: string;
  text: string;
  start_offset_ms: number;
  end_offset_ms: number;
  is_final: boolean;
  speaker_type?: Speaker;
}

// What the server sends back: a transcript item, or one of the two cumulative acks —
// AUDIO_CHUNK_ACK once the audio up to ack_id is received, TRANSCRIPTION_ACK once it
// is fully transcribed.
export type TranscribeServerMessage =
  | ({ type: "TRANSCRIPT_ITEM" } & TranscriptItem)
  | { type: "AUDIO_CHUNK_ACK"; ack_id: number }
  | { type: "TRANSCRIPTION_ACK"; ack_id: number };

export const TRANSCRIBE_STREAM_ID = "stream1";
// Binary frames name their stream by its position in the CONFIG's `streams`.
const TRANSCRIBE_STREAM_INDEX = 0;
export const TRANSCRIBE_SPEECH_LOCALES = ["ENGLISH_US", "FRENCH_FR"] as const;

// #region transcribe-messages
// The messages a client sends over transcribe-ws.

export function buildTranscribeConfig(audioEncoding: AudioEncoding) {
  return {
    type: "CONFIG" as const,
    audio_format: buildAudioFormat(audioEncoding),
    // Audio chunks are sent as binary frames, not as AUDIO_CHUNK messages.
    binary_frame_format: "COMPACT" as const,
    speech_locales: TRANSCRIBE_SPEECH_LOCALES,
    streams: [
      {
        id: TRANSCRIBE_STREAM_ID,
        speaker_type: "UNSPECIFIED",
      },
    ],
    enable_acks: true,
    split_by_sentence: true,
  };
}

// One audio chunk — PCM samples or a single Opus packet — as a binary frame.
export function buildAudioFrame(seqId: number, audio: Uint8Array): ArrayBuffer {
  return buildCompactAudioFrame(TRANSCRIBE_STREAM_INDEX, seqId, audio);
}

export const TRANSCRIBE_END_MESSAGE = {
  type: "END" as const,
};
// #endregion transcribe-messages

export async function connectTranscribeWebSocket(): Promise<WebSocket> {
  return nablaWebSocket("/v1/core/user/transcribe-ws", "transcribe-protocol");
}
