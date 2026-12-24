#!/usr/bin/env node
/**
 * Zero-dependency Local Stdio MCP Server (`src/mcp/stdio.mjs`).
 *
 * Supports both newline-delimited JSON-RPC (MCP standard stdio, LF and CRLF)
 * and LSP Content-Length framing with concurrent frame dispatch and clean EOF shutdown.
 * Ready for Claude Code, Codex CLI, Cursor, Gemini CLI, and Antigravity.
 */
import { loadNodeEnv } from "../core/env.mjs";
import { handleMcpRequest } from "./handler.mjs";

await loadNodeEnv();

const MAX_FRAME_BYTES = 1024 * 1024;
const MAX_CONCURRENT_FRAMES = 8;

let buffer = Buffer.alloc(0);
let useContentLength = false;
let discardUntilNewline = false;
const pendingFrames = [];
let inFlight = 0;
let stdinClosed = false;
let stdoutBroken = false;
let exiting = false;

process.stdout.on("error", (err) => {
  if (err?.code === "EPIPE" || err?.code === "ERR_STREAM_DESTROYED") {
    stdoutBroken = true;
    process.exit(0);
  }
});

function writeMessage(obj, contentLength = useContentLength) {
  if (!obj || stdoutBroken) return;
  const payload = JSON.stringify(obj);
  try {
    if (contentLength) {
      const bytes = Buffer.byteLength(payload, "utf8");
      process.stdout.write(`Content-Length: ${bytes}\r\n\r\n${payload}`);
    } else {
      process.stdout.write(`${payload}\n`);
    }
  } catch (err) {
    if (err?.code === "EPIPE" || err?.code === "ERR_STREAM_DESTROYED") {
      stdoutBroken = true;
      process.exit(0);
    }
    throw err;
  }
}

function maybeExit() {
  if (!stdinClosed || inFlight > 0 || pendingFrames.length > 0 || exiting) return;
  exiting = true;
  if (stdoutBroken) {
    process.exit(0);
    return;
  }
  const forceTimer = setTimeout(() => process.exit(0), 250);
  forceTimer.unref?.();
  if (process.stdout.writableNeedDrain || process.stdout.writableLength > 0) {
    process.stdout.once("drain", () => process.exit(0));
  } else {
    try {
      process.stdout.write("", () => process.exit(0));
    } catch {
      process.exit(0);
    }
  }
}

async function dispatchRaw(frame) {
  const trimmed = String(frame?.text || "").trim();
  if (!trimmed) return;
  const contentLength = Boolean(frame?.contentLength);
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    writeMessage({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, contentLength);
    return;
  }
  try {
    const resp = await handleMcpRequest(parsed);
    if (resp) writeMessage(resp, contentLength);
  } catch (err) {
    process.stderr.write(`[falconet mcp error] ${String(err?.message || err)}\n`);
    if (parsed && typeof parsed === "object" && parsed.id !== undefined) {
      writeMessage(
        { jsonrpc: "2.0", id: parsed.id, error: { code: -32603, message: "Internal server error" } },
        contentLength
      );
    }
  }
}

function emitOversizedFrameError(contentLength) {
  writeMessage(
    {
      jsonrpc: "2.0",
      id: null,
      error: { code: -32600, message: `Invalid Request: frame exceeds maximum size of ${MAX_FRAME_BYTES} bytes` },
    },
    contentLength
  );
}

function pumpQueue() {
  while (inFlight < MAX_CONCURRENT_FRAMES && pendingFrames.length > 0) {
    const frame = pendingFrames.shift();
    inFlight++;
    dispatchRaw(frame)
      .catch((err) => {
        process.stderr.write(`[falconet mcp error] ${String(err?.message || err)}\n`);
      })
      .finally(() => {
        inFlight--;
        pumpQueue();
        maybeExit();
      });
  }
}

function enqueueFrame(frame) {
  pendingFrames.push(frame);
  pumpQueue();
}

function consumeBytes(count) {
  if (count >= buffer.length) {
    buffer = Buffer.alloc(0);
  } else {
    buffer = Buffer.from(buffer.subarray(count));
  }
}

function extractFrames() {
  const frames = [];
  while (buffer.length > 0) {
    if (discardUntilNewline) {
      const nlIdx = buffer.indexOf(0x0a);
      if (nlIdx === -1) {
        buffer = Buffer.alloc(0);
        break;
      }
      consumeBytes(nlIdx + 1);
      discardUntilNewline = false;
      continue;
    }

    const strHead = buffer.subarray(0, Math.min(buffer.length, 64)).toString("utf8");
    if (/^(?:Content-Length|Content-Type):/i.test(strHead)) {
      useContentLength = true;
      let sepIdx = buffer.indexOf("\r\n\r\n");
      let sepLen = 4;
      if (sepIdx === -1) {
        sepIdx = buffer.indexOf("\n\n");
        sepLen = 2;
      }
      if (sepIdx === -1) {
        if (buffer.length > MAX_FRAME_BYTES) {
          emitOversizedFrameError(true);
          buffer = Buffer.alloc(0);
        }
        break;
      }
      const header = buffer.subarray(0, sepIdx).toString("utf8");
      const m = header.match(/Content-Length:\s*(\d+)/i);
      if (!m) {
        consumeBytes(sepIdx + sepLen);
        continue;
      }
      const len = Number(m[1]);
      if (!Number.isSafeInteger(len) || len < 0) {
        consumeBytes(sepIdx + sepLen);
        continue;
      }
      if (len > MAX_FRAME_BYTES) {
        emitOversizedFrameError(true);
        const bodyStart = sepIdx + sepLen;
        if (buffer.length >= bodyStart + len) {
          consumeBytes(bodyStart + len);
          continue;
        }
        const remHead = buffer.subarray(bodyStart, Math.min(buffer.length, bodyStart + 64)).toString("utf8");
        if (/^(?:Content-Length|Content-Type):/i.test(remHead)) {
          consumeBytes(bodyStart);
          continue;
        }
        buffer = Buffer.alloc(0);
        break;
      }
      const bodyStart = sepIdx + sepLen;
      const total = bodyStart + len;
      if (buffer.length < total) break;
      const body = buffer.subarray(bodyStart, total).toString("utf8");
      consumeBytes(total);
      const trimmed = body.replace(/^\uFEFF/, "").trim();
      if (trimmed) {
        frames.push({ text: trimmed, contentLength: true });
      }
    } else {
      const nlIdx = buffer.indexOf(0x0a);
      if (nlIdx === -1) {
        if (buffer.length > MAX_FRAME_BYTES) {
          emitOversizedFrameError(false);
          buffer = Buffer.alloc(0);
          discardUntilNewline = true;
        }
        break;
      }
      const lineEnd = nlIdx > 0 && buffer[nlIdx - 1] === 0x0d ? nlIdx - 1 : nlIdx;
      if (lineEnd > MAX_FRAME_BYTES) {
        emitOversizedFrameError(false);
        consumeBytes(nlIdx + 1);
        continue;
      }
      const line = buffer.subarray(0, lineEnd).toString("utf8");
      consumeBytes(nlIdx + 1);
      const trimmed = line.replace(/^\uFEFF/, "").trim();
      if (trimmed) {
        frames.push({ text: trimmed, contentLength: false });
      }
    }
  }
  return frames;
}

function drainBuffer() {
  const frames = extractFrames();
  for (const frame of frames) {
    enqueueFrame(frame);
  }
}

function onStdinClosed() {
  if (stdinClosed) return;
  stdinClosed = true;
  if (discardUntilNewline) {
    buffer = Buffer.alloc(0);
    discardUntilNewline = false;
  } else if (buffer.length > MAX_FRAME_BYTES) {
    emitOversizedFrameError(useContentLength);
    buffer = Buffer.alloc(0);
  } else if (buffer.length > 0) {
    const tail = buffer.toString("utf8").replace(/^\uFEFF/, "").trim();
    buffer = Buffer.alloc(0);
    if (tail && !/^(?:Content-Length|Content-Type):/i.test(tail)) {
      enqueueFrame({ text: tail, contentLength: false });
    }
  }
  maybeExit();
}

process.stdin.on("data", (chunk) => {
  buffer = buffer.length === 0 ? Buffer.from(chunk) : Buffer.concat([buffer, chunk]);
  drainBuffer();
});

process.stdin.on("end", onStdinClosed);
process.stdin.on("close", onStdinClosed);
process.stdin.on("error", onStdinClosed);
