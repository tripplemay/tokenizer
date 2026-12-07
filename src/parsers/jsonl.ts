import { closeSync, fstatSync, openSync, readFileSync, readSync } from "node:fs";

export const JSONL_CHUNK_BYTES = 65_536;

export type JsonlLine = {
  text: string;
  lineNumber: number;
  // Byte offset immediately after this line, including its newline. Byte
  // offsets keep cursor comparisons correct when a line contains UTF-8 text.
  endOffset: number;
};

export type JsonlStreamLine = {
  text: string;
  endOffset: number;
  lineStartOffset: number;
  /** Exact 1-based line number when known without extra pass, or lazily counted on demand. */
  getLineNumber: () => number;
};

export type JsonlFile = {
  lines: JsonlLine[];
  byteLength: number;
};

export function readJsonlFile(path: string): JsonlFile {
  const bytes = readFileSync(path);
  const lines: JsonlLine[] = [];
  let start = 0;
  let lineNumber = 1;

  for (let index = 0; index < bytes.length; index += 1) {
    if (bytes[index] !== 0x0a) continue;
    const textEnd = index > start && bytes[index - 1] === 0x0d ? index - 1 : index;
    lines.push({
      text: bytes.subarray(start, textEnd).toString("utf8"),
      lineNumber,
      endOffset: index + 1
    });
    start = index + 1;
    lineNumber += 1;
  }

  // Keep an unterminated final line. If it is incomplete and fails JSON.parse,
  // the next append crosses the saved byte offset and retries the whole line.
  if (start < bytes.length) {
    lines.push({
      text: bytes.subarray(start).toString("utf8"),
      lineNumber,
      endOffset: bytes.length
    });
  }

  return { lines, byteLength: bytes.length };
}

function findLineStartOffsetInFd(fd: number, offset: number): number {
  if (offset <= 0) return 0;
  const checkByte = Buffer.allocUnsafe(1);
  if (readSync(fd, checkByte, 0, 1, offset - 1) === 1 && checkByte[0] === 0x0a) {
    return offset;
  }
  const chunk = Buffer.allocUnsafe(JSONL_CHUNK_BYTES);
  let pos = offset;
  while (pos > 0) {
    const start = Math.max(0, pos - JSONL_CHUNK_BYTES);
    const len = pos - start;
    const bytesRead = readSync(fd, chunk, 0, len, start);
    if (bytesRead <= 0) break;
    const nlIndex = chunk.subarray(0, bytesRead).lastIndexOf(0x0a);
    if (nlIndex !== -1) {
      return start + nlIndex + 1;
    }
    pos = start;
  }
  return 0;
}

export function findLineStartOffset(path: string, offset: number): number {
  const fd = openSync(path, "r");
  try {
    const size = fstatSync(fd).size;
    return findLineStartOffsetInFd(fd, Math.min(offset, size));
  } finally {
    closeSync(fd);
  }
}

export function countNewlinesBeforeInFd(fd: number, byteOffset: number): number {
  if (byteOffset <= 0) return 0;
  const chunk = Buffer.allocUnsafe(JSONL_CHUNK_BYTES);
  let pos = 0;
  let count = 0;
  while (pos < byteOffset) {
    const toRead = Math.min(JSONL_CHUNK_BYTES, byteOffset - pos);
    const bytesRead = readSync(fd, chunk, 0, toRead, pos);
    if (bytesRead <= 0) break;
    const slice = chunk.subarray(0, bytesRead);
    let idx = 0;
    while (idx < slice.length) {
      const nl = slice.indexOf(0x0a, idx);
      if (nl === -1) break;
      count += 1;
      idx = nl + 1;
    }
    pos += bytesRead;
  }
  return count;
}

function stripTrailingCr(buf: Buffer): Buffer {
  return buf.length > 0 && buf[buf.length - 1] === 0x0d ? buf.subarray(0, buf.length - 1) : buf;
}

export function forEachJsonlLineFrom(
  path: string,
  startOffset: number,
  onLine: (line: JsonlStreamLine) => boolean | void,
  options?: { startLineNumber?: number; needLineNumber?: boolean }
): { byteLength: number; effectiveStart: number; lineCount: number | undefined } {
  const fd = openSync(path, "r");
  try {
    const byteLength = fstatSync(fd).size;
    const clamped = Math.max(0, Math.min(startOffset, byteLength));
    const effectiveStart = findLineStartOffsetInFd(fd, clamped);

    let knownBaseLineNumber: number | null =
      effectiveStart === 0
        ? 1
        : typeof options?.startLineNumber === "number" && Number.isSafeInteger(options.startLineNumber) && options.startLineNumber >= 1
          ? options.startLineNumber
          : options?.needLineNumber
            ? countNewlinesBeforeInFd(fd, effectiveStart) + 1
            : null;

    const ensureBaseLineNumber = (): number => {
      if (knownBaseLineNumber === null) {
        knownBaseLineNumber = countNewlinesBeforeInFd(fd, effectiveStart) + 1;
      }
      return knownBaseLineNumber;
    };

    const chunk = Buffer.allocUnsafe(JSONL_CHUNK_BYTES);
    let pendingParts: Buffer[] = [];
    let currentLineStart = effectiveStart;
    let relativeLineIndex = 0;
    let pos = effectiveStart;
    let stopped = false;

    while (pos < byteLength && !stopped) {
      const toRead = Math.min(JSONL_CHUNK_BYTES, byteLength - pos);
      const bytesRead = readSync(fd, chunk, 0, toRead, pos);
      if (bytesRead <= 0) break;
      const view = chunk.subarray(0, bytesRead);
      let sliceStart = 0;

      while (sliceStart < bytesRead) {
        const nlIdx = view.indexOf(0x0a, sliceStart);
        if (nlIdx === -1) {
          pendingParts.push(Buffer.from(view.subarray(sliceStart, bytesRead)));
          break;
        }
        const seg = view.subarray(sliceStart, nlIdx);
        let lineBuf: Buffer;
        if (pendingParts.length > 0) {
          pendingParts.push(Buffer.from(seg));
          lineBuf = Buffer.concat(pendingParts);
          pendingParts = [];
        } else {
          lineBuf = seg;
        }
        const lineIndex = relativeLineIndex;
        relativeLineIndex += 1;
        const lineStartOffset = currentLineStart;
        const endOffset = pos + nlIdx + 1;
        currentLineStart = endOffset;
        sliceStart = nlIdx + 1;

        const keepGoing = onLine({
          text: stripTrailingCr(lineBuf).toString("utf8"),
          endOffset,
          lineStartOffset,
          getLineNumber: () => ensureBaseLineNumber() + lineIndex
        });
        if (keepGoing === false) {
          stopped = true;
          break;
        }
      }

      pos += bytesRead;
    }

    if (!stopped && pendingParts.length > 0) {
      const lineBuf = Buffer.concat(pendingParts);
      const lineIndex = relativeLineIndex;
      relativeLineIndex += 1;
      onLine({
        text: stripTrailingCr(lineBuf).toString("utf8"),
        endOffset: byteLength,
        lineStartOffset: currentLineStart,
        getLineNumber: () => ensureBaseLineNumber() + lineIndex
      });
    }

    const totalLines = knownBaseLineNumber !== null && !stopped ? knownBaseLineNumber - 1 + relativeLineIndex : undefined;
    return { byteLength, effectiveStart, lineCount: totalLines };
  } finally {
    closeSync(fd);
  }
}

export function forEachRawLineMatching(
  path: string,
  maxOffset: number,
  needles: readonly Buffer[],
  onMatch: (lineText: string, endOffset: number) => boolean | void
): void {
  if (maxOffset <= 0 || needles.length === 0) return;
  const fd = openSync(path, "r");
  try {
    const fileSize = fstatSync(fd).size;
    const limit = Math.min(maxOffset, fileSize);
    const chunk = Buffer.allocUnsafe(JSONL_CHUNK_BYTES);
    let pendingParts: Buffer[] = [];
    let pos = 0;
    let stopped = false;

    const dispatchIfMatch = (lineBuf: Buffer, endOffset: number) => {
      const clean = stripTrailingCr(lineBuf);
      if (clean.length === 0) return;
      for (const needle of needles) {
        if (clean.includes(needle)) {
          if (onMatch(clean.toString("utf8"), endOffset) === false) stopped = true;
          return;
        }
      }
    };

    while (pos < limit && !stopped) {
      const toRead = Math.min(JSONL_CHUNK_BYTES, limit - pos);
      const bytesRead = readSync(fd, chunk, 0, toRead, pos);
      if (bytesRead <= 0) break;
      const view = chunk.subarray(0, bytesRead);
      let sliceStart = 0;

      while (sliceStart < bytesRead) {
        const nlIdx = view.indexOf(0x0a, sliceStart);
        if (nlIdx === -1) {
          pendingParts.push(Buffer.from(view.subarray(sliceStart, bytesRead)));
          break;
        }
        const seg = view.subarray(sliceStart, nlIdx);
        let lineBuf: Buffer;
        if (pendingParts.length > 0) {
          pendingParts.push(Buffer.from(seg));
          lineBuf = Buffer.concat(pendingParts);
          pendingParts = [];
        } else {
          lineBuf = seg;
        }
        sliceStart = nlIdx + 1;
        dispatchIfMatch(lineBuf, pos + nlIdx + 1);
        if (stopped) break;
      }
      pos += bytesRead;
    }

    if (!stopped && pendingParts.length > 0) {
      dispatchIfMatch(Buffer.concat(pendingParts), limit);
    }
  } finally {
    closeSync(fd);
  }
}

export function scanRawLinesBackward(
  path: string,
  maxOffset: number,
  onLine: (lineBuf: Buffer, endOffset: number) => boolean | void
): void {
  if (maxOffset <= 0) return;
  const fd = openSync(path, "r");
  try {
    const fileSize = fstatSync(fd).size;
    let pos = Math.min(maxOffset, fileSize);
    const chunk = Buffer.allocUnsafe(JSONL_CHUNK_BYTES);
    let trailingParts: Buffer[] = [];
    let trailingEndOffset = pos;

    while (pos > 0) {
      const start = Math.max(0, pos - JSONL_CHUNK_BYTES);
      const len = pos - start;
      const bytesRead = readSync(fd, chunk, 0, len, start);
      if (bytesRead <= 0) break;
      const view = chunk.subarray(0, bytesRead);
      let sliceEnd = bytesRead;

      while (sliceEnd > 0) {
        const nlIdx = view.lastIndexOf(0x0a, sliceEnd - 1);
        if (nlIdx === -1) {
          trailingParts.unshift(Buffer.from(view.subarray(0, sliceEnd)));
          break;
        }
        const seg = view.subarray(nlIdx + 1, sliceEnd);
        let lineBuf: Buffer;
        if (trailingParts.length > 0) {
          trailingParts.unshift(Buffer.from(seg));
          lineBuf = Buffer.concat(trailingParts);
          trailingParts = [];
        } else {
          lineBuf = seg;
        }
        const endOffset = trailingEndOffset;
        trailingEndOffset = start + nlIdx + 1;
        sliceEnd = nlIdx;
        if (lineBuf.length > 0) {
          if (onLine(stripTrailingCr(lineBuf), endOffset) === false) return;
        }
      }
      pos = start;
    }

    if (trailingParts.length > 0) {
      const lineBuf = stripTrailingCr(Buffer.concat(trailingParts));
      if (lineBuf.length > 0) {
        onLine(lineBuf, trailingEndOffset);
      }
    }
  } finally {
    closeSync(fd);
  }
}
