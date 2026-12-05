import { randomUUID } from 'node:crypto';

/**
 * Project-wide paid API budget (PRD §14: US$80 cap). Every paid model request reserves
 * its worst-case cost first and settles to the actual cost afterwards. A request is
 * refused when the remaining allowance cannot cover its worst case.
 *
 * Amounts are stored as integer micro-dollars (1e-6 USD) to avoid float drift.
 */
export interface SpendSummary {
  capUsd: number;
  settledUsd: number;
  reservedUsd: number;
  remainingUsd: number;
}

export interface SpendLedger {
  /** Returns a reservation ID, or undefined when the cap cannot cover `amountUsd`. */
  reserve(amountUsd: number, ref: string): Promise<string | undefined>;
  /** Replace a reservation with the actual cost. Unknown/settled reservations are ignored. */
  settle(reservationId: string, actualUsd: number): Promise<void>;
  summary(): Promise<SpendSummary>;
}

export const toMicros = (usd: number): number => Math.ceil(usd * 1_000_000);
export const fromMicros = (micros: number): number => micros / 1_000_000;

export class InMemorySpendLedger implements SpendLedger {
  private readonly entries = new Map<string, { reserved: number; actual?: number }>();

  constructor(private readonly capUsd: number) {}

  async reserve(amountUsd: number): Promise<string | undefined> {
    const { settledMicros, reservedMicros } = this.totals();
    if (settledMicros + reservedMicros + toMicros(amountUsd) > toMicros(this.capUsd)) return undefined;
    const id = randomUUID();
    this.entries.set(id, { reserved: toMicros(amountUsd) });
    return id;
  }

  async settle(reservationId: string, actualUsd: number): Promise<void> {
    const entry = this.entries.get(reservationId);
    if (entry && entry.actual === undefined) entry.actual = toMicros(actualUsd);
  }

  async summary(): Promise<SpendSummary> {
    const { settledMicros, reservedMicros } = this.totals();
    return {
      capUsd: this.capUsd,
      settledUsd: fromMicros(settledMicros),
      reservedUsd: fromMicros(reservedMicros),
      remainingUsd: fromMicros(toMicros(this.capUsd) - settledMicros - reservedMicros),
    };
  }

  private totals() {
    let settledMicros = 0;
    let reservedMicros = 0;
    for (const e of this.entries.values()) {
      if (e.actual === undefined) reservedMicros += e.reserved;
      else settledMicros += e.actual;
    }
    return { settledMicros, reservedMicros };
  }
}
