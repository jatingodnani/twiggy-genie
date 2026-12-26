export type DomainErrorCode =
  | "UNAUTHORIZED"
  | "FORBIDDEN"
  | "NOT_FOUND"
  | "VALIDATION_ERROR"
  | "CONFLICT"
  | "RESTAURANT_CLOSED"
  | "WRONG_CITY"
  | "ALLERGEN_VIOLATION"
  | "DIET_VIOLATION"
  | "UNKNOWN_SAFETY_DATA"
  | "DIFFERENT_RESTAURANT_CONFLICT"
  | "EMPTY_CART"
  | "CONFIRMATION_NOT_FOUND"
  | "CONFIRMATION_EXPIRED"
  | "CONFIRMATION_ALREADY_USED"
  | "CONFIRMATION_INVALIDATED"
  | "CART_MODIFIED"
  | "HIGH_VALUE_CONFIRMATION_REQUIRED"
  | "ORDER_NOT_FOUND"
  | "ORDER_NOT_CANCELLABLE";

export class DomainError extends Error {
  readonly code: DomainErrorCode;
  readonly httpStatus: number;
  readonly details?: Record<string, unknown>;

  constructor(
    code: DomainErrorCode,
    message: string,
    httpStatus = 400,
    details?: Record<string, unknown>
  ) {
    super(message);
    this.name = "DomainError";
    this.code = code;
    this.httpStatus = httpStatus;
    this.details = details;
  }

  toJSON() {
    return {
      ok: false as const,
      code: this.code,
      error: this.message,
      ...(this.details ? { details: this.details } : {}),
    };
  }
}
