/**
 * Fail-closed signalling for the evidence -> ATS bridge.
 *
 * A BridgeBlock means "do not promote or release": the input is unknown,
 * restricted, stale, contradictory or unsupported. Callers must never catch a
 * block and continue with a weaker interpretation.
 */
export class BridgeBlock extends Error {
  readonly code: string;
  readonly subject?: string;

  constructor(code: string, message: string, subject?: string) {
    super(message);
    this.name = "BridgeBlock";
    this.code = code;
    this.subject = subject;
  }
}

export interface BlockRecord {
  code: string;
  message: string;
  subject?: string;
}

export function toBlockRecord(error: BridgeBlock): BlockRecord {
  return { code: error.code, message: error.message, ...(error.subject ? { subject: error.subject } : {}) };
}

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
