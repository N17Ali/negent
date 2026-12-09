import { Mp3Encoder } from '@breezystack/lamejs';
import { concatBytes } from './audio';

export function encodeNarrationMp3(pcm: Uint8Array): Uint8Array {
  // Gemini Live supplies 24 kHz mono. Averaging pairs before encoding reduces CPU and storage.
  const encoder = new Mp3Encoder(1, 12000, 32);
  const input = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  const blocks: Uint8Array[] = [];
  for (let offset = 0; offset + 3 < pcm.length; offset += 4608) {
    const samples = new Int16Array(Math.min(1152, Math.floor((pcm.length - offset) / 4)));
    for (let i = 0; i < samples.length; i++) {
      const position = offset + i * 4;
      samples[i] = (input.getInt16(position, true) + input.getInt16(position + 2, true)) / 2;
    }
    blocks.push(encoder.encodeBuffer(samples));
  }
  blocks.push(encoder.flush());
  return concatBytes(blocks);
}
