import {
  AUDIO_SAMPLE_RATE_HZ,
  type AudioEncoding,
  type AudioPacket,
} from "../api/audio.js";

// Sits between an audio source and a websocket: PCM-16 chunks go in, the packets to
// stream come out through the callback it was created with.
export interface AudioPacketEncoder {
  encode(pcm: Int16Array): void;
  // Resolves once the packets of all the audio encoded so far have come out. Call it
  // before sending END, or the last packets are lost.
  flush(): Promise<void>;
  close(): void;
}

export function createAudioPacketEncoder(
  encoding: AudioEncoding,
  onPacket: (packet: AudioPacket) => void,
): AudioPacketEncoder {
  return encoding === "OPUS"
    ? createOpusEncoder(onPacket)
    : createPcmPassthrough(onPacket);
}

// #region opus-encoder
// The API recommends 60 ms Opus frames: fewer, larger packets than the 20 ms default.
const OPUS_FRAME_DURATION_MS = 60;
// Plenty for speech: about a tenth of the 256 kbit/s of 16 kHz PCM-16.
const OPUS_BITRATE_BPS = 24_000;

const OPUS_ENCODER_CONFIG: AudioEncoderConfig = {
  codec: "opus",
  sampleRate: AUDIO_SAMPLE_RATE_HZ,
  numberOfChannels: 1,
  bitrate: OPUS_BITRATE_BPS,
  opus: {
    // Raw Opus packets, one per frame — not an Ogg stream. The API takes exactly one
    // packet per audio chunk (which rules out MediaRecorder: it wraps them in WebM/Ogg).
    format: "opus",
    frameDuration: OPUS_FRAME_DURATION_MS * 1000,
  },
};

// Opus through the WebCodecs AudioEncoder. It re-frames the audio — the 100 ms PCM
// chunks come out as 60 ms packets — and works asynchronously.
function createOpusEncoder(
  onPacket: (packet: AudioPacket) => void,
): AudioPacketEncoder {
  const encoder = new AudioEncoder({
    output: (chunk) => {
      const bytes = new Uint8Array(chunk.byteLength);
      chunk.copyTo(bytes);
      onPacket({
        bytes,
        durationMs: (chunk.duration ?? OPUS_FRAME_DURATION_MS * 1000) / 1000,
      });
    },
    error: (error) => console.error("Opus encoding failed", error),
  });
  encoder.configure(OPUS_ENCODER_CONFIG);
  let encodedSamples = 0;

  return {
    encode(pcm) {
      if (encoder.state !== "configured") {
        return;
      }
      const audioData = new AudioData({
        format: "s16",
        sampleRate: AUDIO_SAMPLE_RATE_HZ,
        numberOfChannels: 1,
        numberOfFrames: pcm.length,
        // In microseconds.
        timestamp: Math.round((encodedSamples / AUDIO_SAMPLE_RATE_HZ) * 1_000_000),
        data: pcm as Int16Array<ArrayBuffer>,
      });
      encodedSamples += pcm.length;
      encoder.encode(audioData);
      audioData.close();
    },
    // The encoder pads the audio left over to a full frame and emits it.
    flush: () =>
      encoder.state === "configured" ? encoder.flush() : Promise.resolve(),
    close: () => {
      if (encoder.state !== "closed") {
        encoder.close();
      }
    },
  };
}

// Not every browser has an Opus AudioEncoder: check before offering it, and stream
// PCM otherwise.
export async function isOpusEncodingSupported(): Promise<boolean> {
  if (typeof AudioEncoder === "undefined") {
    return false;
  }
  const { supported } = await AudioEncoder.isConfigSupported(OPUS_ENCODER_CONFIG);
  return supported === true;
}
// #endregion opus-encoder

export async function preferredAudioEncoding(): Promise<AudioEncoding> {
  return (await isOpusEncodingSupported()) ? "OPUS" : "PCM_S16LE";
}

// Raw PCM needs no encoding: each chunk is streamed as it is.
function createPcmPassthrough(
  onPacket: (packet: AudioPacket) => void,
): AudioPacketEncoder {
  return {
    encode(pcm) {
      onPacket({
        bytes: new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength),
        durationMs: (pcm.length / AUDIO_SAMPLE_RATE_HZ) * 1000,
      });
    },
    flush: () => Promise.resolve(),
    close: () => {},
  };
}
