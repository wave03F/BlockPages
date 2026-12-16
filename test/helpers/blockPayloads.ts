import fc from 'fast-check';

/**
 * Generators and an independent oracle for block payloads. The oracle restates
 * the rules of Requirement 11 (and the documented upper bounds) directly, so
 * it does not share code with `src/lib/blockSchemas.ts`.
 */

export const TYPES = ['heading', 'text', 'post', 'image', 'checklist', 'toggle'] as const;
export type PayloadType = (typeof TYPES)[number];

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function codePoints(value: string): number {
  return [...value].length;
}

function textOk(value: unknown, min: number, max: number): boolean {
  return (
    typeof value === 'string' &&
    !value.includes('\u0000') &&
    value.isWellFormed() &&
    codePoints(value) >= min &&
    codePoints(value) <= max
  );
}

function optional(value: unknown, check: (v: unknown) => boolean): boolean {
  return value === undefined || check(value);
}

function onlyKeys(data: Record<string, unknown>, allowed: string[]): boolean {
  return Object.keys(data).every((key) => allowed.includes(key));
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** True when `data` satisfies the rules of `type`. */
export function payloadIsValid(type: PayloadType, data: unknown): boolean {
  if (!isPlainObject(data)) return false;
  switch (type) {
    case 'heading':
      return (
        onlyKeys(data, ['level', 'text']) &&
        Number.isInteger(data.level) &&
        (data.level as number) >= 1 &&
        (data.level as number) <= 3 &&
        textOk(data.text, 0, 200)
      );
    case 'text':
      return onlyKeys(data, ['text']) && textOk(data.text, 0, 10_000);
    case 'post':
      return (
        onlyKeys(data, ['title', 'body', 'tags', 'authorName', 'createdAt']) &&
        textOk(data.title, 1, 200) &&
        (data.title as string).trim().length > 0 &&
        optional(data.body, (v) => textOk(v, 0, 10_000)) &&
        optional(data.tags, (v) => Array.isArray(v) && v.length <= 5 && v.every((tag) => textOk(tag, 1, 50)))
      );
    case 'image':
      return (
        onlyKeys(data, ['imageId', 'alt', 'caption', 'url']) &&
        typeof data.imageId === 'string' &&
        UUID.test(data.imageId) &&
        optional(data.alt, (v) => textOk(v, 0, 500)) &&
        optional(data.caption, (v) => textOk(v, 0, 1_000))
      );
    case 'checklist':
      return (
        onlyKeys(data, ['items']) &&
        Array.isArray(data.items) &&
        data.items.length <= 50 &&
        data.items.every(
          (item) =>
            isPlainObject(item) &&
            onlyKeys(item, ['text', 'done']) &&
            textOk(item.text, 0, 1_000) &&
            typeof item.done === 'boolean',
        )
      );
    case 'toggle':
      return (
        onlyKeys(data, ['title', 'collapsed']) &&
        textOk(data.title, 0, 200) &&
        optional(data.collapsed, (v) => typeof v === 'boolean')
      );
  }
}

const junk = fc.oneof(
  fc.constant(null),
  fc.integer(),
  fc.double({ noNaN: true }),
  fc.boolean(),
  fc.array(fc.string(), { maxLength: 3 }),
  fc.dictionary(fc.string({ maxLength: 3 }), fc.string({ maxLength: 3 }), { maxKeys: 2 }),
);

/** Strings around a length boundary, mixing ASCII, Thai and astral characters. */
function textNear(limit: number) {
  return fc.oneof(
    { weight: 4, arbitrary: fc.string({ unit: 'grapheme', maxLength: Math.min(limit, 40) }) },
    {
      weight: 2,
      arbitrary: fc
        .tuple(fc.integer({ min: Math.max(0, limit - 2), max: limit + 2 }), fc.constantFrom('x', 'ก', '😀'))
        .map(([n, ch]) => ch.repeat(n)),
    },
    { weight: 1, arbitrary: fc.constantFrom('', '   ', 'a\u0000b', '\uD800') },
  );
}

function field<T>(valid: fc.Arbitrary<T>, invalidWeight = 1) {
  return fc.oneof(
    { weight: 6, arbitrary: valid as fc.Arbitrary<unknown> },
    { weight: invalidWeight, arbitrary: junk as fc.Arbitrary<unknown> },
    { weight: invalidWeight, arbitrary: fc.constant(undefined) },
  );
}

/** Drops undefined fields, the way JSON serialization does. */
function compact(record: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(record).filter(([, v]) => v !== undefined));
}

const extraKey = fc.option(fc.constantFrom('extra', 'type', 'children', 'id'), { nil: undefined, freq: 8 });

function withExtra(arb: fc.Arbitrary<Record<string, unknown>>) {
  return fc.tuple(arb, extraKey).map(([data, extra]) => (extra ? { ...data, [extra]: 'x' } : data));
}

export function imageIdArb(existing: string[]) {
  return fc.oneof(
    { weight: 4, arbitrary: existing.length ? fc.constantFrom(...existing) : fc.uuid() },
    { weight: 2, arbitrary: fc.uuid() },
    { weight: 1, arbitrary: fc.constantFrom('not-a-uuid', '', 'https://evil.example/x.png') },
  );
}

/** A payload for `type`, valid or invalid at roughly even odds. */
export function payloadArb(type: PayloadType, imageIds: string[] = []): fc.Arbitrary<unknown> {
  let arb: fc.Arbitrary<Record<string, unknown>>;
  switch (type) {
    case 'heading':
      arb = fc
        .record({
          level: field(fc.oneof(fc.constantFrom(1, 2, 3), fc.constantFrom(0, 4, 1.5, -1))),
          text: field(textNear(200)),
        })
        .map(compact);
      break;
    case 'text':
      arb = fc.record({ text: field(textNear(10_000)) }).map(compact);
      break;
    case 'post':
      arb = fc
        .record({
          title: field(textNear(200)),
          body: field(fc.string({ maxLength: 50 })),
          tags: field(fc.array(textNear(50), { maxLength: 7 })),
          authorName: fc.option(fc.string({ maxLength: 10 }), { nil: undefined }),
          createdAt: fc.option(fc.constant('1999-01-01T00:00:00.000Z'), { nil: undefined }),
        })
        .map(compact);
      break;
    case 'image':
      arb = fc
        .record({
          imageId: field(imageIdArb(imageIds)),
          alt: field(textNear(500)),
          caption: field(fc.string({ maxLength: 30 })),
          url: fc.option(fc.constant('https://evil.example/x.png'), { nil: undefined }),
        })
        .map(compact);
      break;
    case 'checklist':
      arb = fc
        .record({
          items: field(
            fc.oneof(
              fc.array(
                fc.record({ text: field(fc.string({ maxLength: 20 }), 1), done: field(fc.boolean(), 1) }).map(compact),
                { maxLength: 6 },
              ),
              fc.integer({ min: 49, max: 52 }).map((n) => Array.from({ length: n }, (_, i) => ({ text: `${i}`, done: false }))),
            ),
          ),
        })
        .map(compact);
      break;
    case 'toggle':
      arb = fc.record({ title: field(textNear(200)), collapsed: field(fc.boolean()) }).map(compact);
      break;
  }
  return fc.oneof({ weight: 12, arbitrary: withExtra(arb) }, { weight: 1, arbitrary: junk });
}

export const typedPayloadArb = (imageIds: string[] = []) =>
  fc.constantFrom(...TYPES).chain((type) => payloadArb(type, imageIds).map((data) => ({ type, data })));
