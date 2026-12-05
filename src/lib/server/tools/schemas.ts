/**
 * Small builders for strict JSON Schemas. Every object rejects unknown properties and every
 * string, array and number is bounded (PRD §6).
 */
import type { JsonSchema } from '../../shared/contracts';

export const S = {
  obj(properties: Record<string, JsonSchema>, required: string[] = Object.keys(properties)): JsonSchema {
    return { type: 'object', properties, required, additionalProperties: false };
  },
  str(maxLength = 200, minLength = 0): JsonSchema {
    return { type: 'string', minLength, maxLength };
  },
  pattern(pattern: string, maxLength = 64): JsonSchema {
    return { type: 'string', pattern, maxLength };
  },
  id(prefix: string): JsonSchema {
    return { type: 'string', pattern: `^${prefix}-[0-9]{4}$` };
  },
  int(minimum: number, maximum: number): JsonSchema {
    return { type: 'integer', minimum, maximum };
  },
  num(minimum: number, maximum: number): JsonSchema {
    return { type: 'number', minimum, maximum };
  },
  bool(): JsonSchema {
    return { type: 'boolean' };
  },
  enum(values: readonly string[]): JsonSchema {
    return { type: 'string', enum: [...values] };
  },
  arr(items: JsonSchema, maxItems = 100): JsonSchema {
    return { type: 'array', items, maxItems };
  },
  nullable(schema: JsonSchema): JsonSchema {
    return { anyOf: [schema, { type: 'null' }] };
  },
  isoTime(): JsonSchema {
    return { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(\\.\\d{3})?Z$', maxLength: 30 };
  },
};

export const ORDER_STATUSES = ['PLACED', 'SHIPPED', 'DELIVERED', 'CANCELLED', 'ON_HOLD'] as const;
export const MINOR = S.int(0, 100_000_000);
export const CURRENCY = S.enum(['EUR']);
export const OPERATION_ID = S.pattern('^OP-[0-9a-f]{12}$', 15);
/** Invocation IDs are server-generated; accept UUIDs and other bounded opaque IDs. */
export const INVOCATION_ID = S.pattern('^[A-Za-z0-9_.:-]{1,100}$', 100);
export const QUOTE_TOKEN = S.pattern('^QT-[0-9a-f]{32}\\.[0-9a-f]{32}$', 70);
