export type ErrorCode =
  | 'INVALID_REQUEST'
  | 'INVALID_SUBJECT'
  | 'INVALID_SCHEMA'
  | 'INVALID_VERSION'
  | 'SUBJECT_NOT_FOUND'
  | 'VERSION_NOT_FOUND'
  | 'SCHEMA_NOT_FOUND'
  | 'INCOMPATIBLE_SCHEMA'
  | 'NOT_SOFT_DELETED'
  | 'UNAUTHORIZED'
  | 'PAYLOAD_TOO_LARGE'
  | 'INTERNAL';

const STATUS: Record<ErrorCode, number> = {
  INVALID_REQUEST: 400,
  INVALID_SUBJECT: 400,
  INVALID_VERSION: 400,
  INVALID_SCHEMA: 422,
  SUBJECT_NOT_FOUND: 404,
  VERSION_NOT_FOUND: 404,
  SCHEMA_NOT_FOUND: 404,
  INCOMPATIBLE_SCHEMA: 409,
  NOT_SOFT_DELETED: 409,
  UNAUTHORIZED: 401,
  PAYLOAD_TOO_LARGE: 413,
  INTERNAL: 500,
};

export class RegistryError extends Error {
  readonly status: number;
  constructor(
    readonly code: ErrorCode,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = 'RegistryError';
    this.status = STATUS[code];
  }
}
