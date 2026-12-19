/** One webhook as the provider sent it: the exact bytes and the headers that sign them. */
export interface Delivery {
  readonly eventId: string;
  readonly raw: Uint8Array;
  readonly headers: Readonly<Record<string, string>>;
}

/** Each delivery sent `times` times in a row: providers retry, so duplicates are normal, not errors. */
export function duplicated(deliveries: readonly Delivery[], times = 2): Delivery[] {
  return deliveries.flatMap((d) => Array.from({ length: times }, () => d));
}

/** Latest first: providers do not promise to deliver events in the order they happened. */
export function reversed(deliveries: readonly Delivery[]): Delivery[] {
  return [...deliveries].reverse();
}

/** The same signature over a body that changed by one byte: what an attacker or a corrupting proxy would produce. */
export function tampered(delivery: Delivery): Delivery {
  const raw = new Uint8Array(delivery.raw);
  raw[raw.length - 2] = (raw[raw.length - 2]! ^ 0x01) as number;
  return { ...delivery, raw };
}

/** Send deliveries one after another, in the order given, and collect what the receiver said about each. */
export async function replay<T>(deliveries: readonly Delivery[], deliver: (delivery: Delivery) => Promise<T>): Promise<T[]> {
  const results: T[] = [];
  for (const d of deliveries) results.push(await deliver(d));
  return results;
}
