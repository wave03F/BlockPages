import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { extractSearchText, isBlockType, parseBlockData, searchTextFor } from '../../src/lib/blockSchemas';
import { ValidationError } from '../../src/lib/errors';
import { payloadIsValid, typedPayloadArb } from '../helpers/blockPayloads';

describe('block schemas', () => {
  // Feature: block-pages-backend, Property 21: Per-type validation matches the rules
  it('accepts a payload if and only if it satisfies the rules of its type', () => {
    fc.assert(
      fc.property(typedPayloadArb(), ({ type, data }) => {
        const valid = payloadIsValid(type, data);
        let parsed: unknown;
        let failure: unknown;
        try {
          parsed = parseBlockData(type, data);
        } catch (error) {
          failure = error;
        }

        if (valid) {
          expect(failure).toBeUndefined();
          // Server-owned fields never survive parsing.
          expect(parsed).not.toHaveProperty('authorName');
          expect(parsed).not.toHaveProperty('createdAt');
          expect(parsed).not.toHaveProperty('url');
        } else {
          expect(failure).toBeInstanceOf(ValidationError);
          const details = (failure as ValidationError).details as { field: string; rule: string }[];
          expect(details.length).toBeGreaterThan(0);
          for (const detail of details) {
            expect(detail.field).toMatch(/^data(\.|$)/);
            expect(typeof detail.rule).toBe('string');
            expect(detail.rule.length).toBeGreaterThan(0);
          }
        }
      }),
      { numRuns: 1000 },
    );
  });

  it('names the field and the rule', () => {
    const cases: [Parameters<typeof parseBlockData>[0], unknown, string][] = [
      ['heading', { level: 4, text: 'x' }, 'data.level'],
      ['heading', { level: 1, text: 'x'.repeat(201) }, 'data.text'],
      ['text', { text: 'x'.repeat(10_001) }, 'data.text'],
      ['post', { title: '  ' }, 'data.title'],
      ['post', { title: 't', tags: ['1', '2', '3', '4', '5', '6'] }, 'data.tags'],
      ['checklist', { items: [{ text: 'a' }] }, 'data.items.0.done'],
      ['checklist', { items: Array.from({ length: 51 }, () => ({ text: '', done: true })) }, 'data.items'],
      ['toggle', { title: 't', collapsed: 'yes' }, 'data.collapsed'],
      ['text', { text: 'a', color: 'red' }, 'data.color'],
      ['text', 'just a string', 'data'],
    ];
    for (const [type, data, field] of cases) {
      try {
        parseBlockData(type, data);
        throw new Error(`expected ${type} ${JSON.stringify(data)} to be rejected`);
      } catch (error) {
        expect(error).toBeInstanceOf(ValidationError);
        expect((error as ValidationError).details).toContainEqual({ field, rule: expect.any(String) });
      }
    }
  });

  it('knows exactly the six block types', () => {
    for (const type of ['heading', 'text', 'post', 'image', 'checklist', 'toggle']) expect(isBlockType(type)).toBe(true);
    for (const type of ['Heading', 'video', '', 'toString', null, 1]) expect(isBlockType(type)).toBe(false);
  });
});

describe('search text extraction', () => {
  it('collects the indexed fields of each type', () => {
    expect(extractSearchText('heading', { level: 1, text: 'Title' })).toBe('Title');
    expect(extractSearchText('text', { text: 'Body' })).toBe('Body');
    expect(extractSearchText('post', { title: 'T', body: 'B', tags: ['x', 'y'] })).toBe('T B x y');
    expect(extractSearchText('image', { imageId: 'i', alt: 'Alt', caption: 'Cap', url: '/u' })).toBe('Alt Cap');
    expect(extractSearchText('checklist', { items: [{ text: 'one', done: true }, { text: 'two', done: false }] })).toBe(
      'one two',
    );
    expect(extractSearchText('toggle', { title: 'Fold', collapsed: true })).toBe('Fold');
  });

  it('segments Thai words in the stored search text', () => {
    expect(searchTextFor('text', { text: 'ภาษาไทยง่าย and English' })).toBe('ภาษา ไทย ง่าย and English');
  });
});
