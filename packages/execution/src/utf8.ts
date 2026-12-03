export function trimTrailingIncompleteUtf8<T extends Uint8Array>(buffer: T): T {
  if (buffer.length === 0) {
    return buffer;
  }
  // Walk back up to 3 bytes to see if the buffer ends with a truncated multi-byte UTF-8 sequence.
  const maxLookback = Math.min(3, buffer.length);
  for (let i = 1; i <= maxLookback; i++) {
    const byte = buffer[buffer.length - i]!;
    if ((byte & 0b1000_0000) === 0) {
      return buffer;
    }
    if ((byte & 0b1100_0000) === 0b1100_0000) {
      let expectedLength = 1;
      if ((byte & 0b1110_0000) === 0b1100_0000) {
        expectedLength = 2;
      } else if ((byte & 0b1111_0000) === 0b1110_0000) {
        expectedLength = 3;
      } else if ((byte & 0b1111_1000) === 0b1111_0000) {
        expectedLength = 4;
      }
      if (i < expectedLength) {
        return buffer.subarray(0, buffer.length - i) as T;
      }
      return buffer;
    }
  }
  return buffer;
}
