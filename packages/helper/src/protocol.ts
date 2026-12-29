// The messages between the app and the helper: JSON-RPC 2.0, one message per line.
// The Rust side of the same agreement is crates/mw-runtime/src/protocol.rs.

export const PROTOCOL_VERSION = 1;

export const ErrorCode = {
  unreadable: -32700,
  invalidRequest: -32600,
  unknownMethod: -32601,
  failed: -32603,
  /** The work was cancelled and has stopped. */
  cancelled: -32001,
  /** The work was cancelled and had not stopped in time, so it may still be running. */
  notStopped: -32002,
} as const;

export type RequestId = number | string;

export interface HelloResult {
  protocol: number;
  helperVersion: string;
  nodeVersion: string;
}

export interface ProgressParams {
  requestId: RequestId;
  done: number;
  total: number;
  message?: string;
}

export interface CancelParams {
  requestId: RequestId;
}

export type Outgoing =
  | { jsonrpc: "2.0"; id: RequestId; result: unknown }
  | { jsonrpc: "2.0"; id: RequestId | null; error: { code: number; message: string } }
  | { jsonrpc: "2.0"; method: "job/progress"; params: ProgressParams };
