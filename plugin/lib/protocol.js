// Relay <-> tunnel binary/text protocol constants.
// Keep in sync with server/lib/protocol.js.

export const TUNNEL_PATH = '/tunnel'
export const TOKEN_PATH_PREFIX = '/t'

// Binary WebSocket frame layout (all frames sent with { binary: true }):
//   byte 0     : frame type (one of FRAME_* below)
//   bytes 1..4 : stream id, unsigned 32-bit big-endian
//   bytes 5..  : payload
export const FRAME_HEADER_BYTES = 5

export const FRAME_HTTP_REQ_BODY = 1
export const FRAME_HTTP_RES_BODY = 2
export const FRAME_WS_TEXT = 3
export const FRAME_WS_BINARY = 4

export function encodeBinaryFrame(type, id, payload) {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload)
  const buf = Buffer.allocUnsafe(FRAME_HEADER_BYTES + body.length)
  buf[0] = type
  buf.writeUInt32BE(id >>> 0, 1)
  body.copy(buf, FRAME_HEADER_BYTES)
  return buf
}

export function decodeBinaryFrame(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < FRAME_HEADER_BYTES) return undefined
  return {
    type: buf[0],
    id: buf.readUInt32BE(1),
    payload: buf.subarray(FRAME_HEADER_BYTES),
  }
}
