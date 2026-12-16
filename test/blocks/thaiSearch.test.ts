import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { thaiSegment } from '../../src/lib/thai';
import { blockApi, makeActor, newPage } from '../helpers/blocks';
import { useTestContext } from '../helpers/context';

const ctx = useTestContext();

/**
 * Everyday Thai nouns and greetings. Every concatenation of up to three of
 * them was checked to segment back into the same words with Node's ICU data.
 * "น้ำ" (water) is left out on purpose: next to "แมว" (cat) the dictionary
 * correctly reads "แมวน้ำ" (seal), a different word.
 */
const THAI_WORDS = [
  'แมว', 'สุนัข', 'โรงเรียน', 'คอมพิวเตอร์', 'ภาษา', 'ประเทศ', 'อาหาร', 'นักเรียน', 'มหาวิทยาลัย',
  'โทรศัพท์', 'หนังสือ', 'รถยนต์', 'ทะเล', 'ภูเขา', 'ดอกไม้', 'ข้าว', 'บ้าน', 'ครอบครัว', 'ตลาด',
  'ห้องสมุด', 'โรงพยาบาล', 'สนามบิน', 'กาแฟ', 'ผลไม้', 'ดนตรี', 'กีฬา', 'ฟุตบอล', 'ความรัก',
  'วันจันทร์', 'สวัสดี', 'ขอบคุณ', 'เมือง', 'ถนน', 'แม่น้ำ', 'ต้นไม้', 'ท้องฟ้า', 'ดวงอาทิตย์',
  'กระดาษ', 'ปากกา', 'โต๊ะ', 'เก้าอี้', 'หน้าต่าง', 'ประตู', 'เสื้อผ้า', 'รองเท้า', 'นาฬิกา',
  'จักรยาน', 'เครื่องบิน', 'รถไฟ',
];

async function matches(query: string): Promise<string[]> {
  const { rows } = await ctx.pool.query<{ id: string }>(
    `SELECT id FROM blocks WHERE deleted_at IS NULL AND search_tsv @@ plainto_tsquery('simple', $1)`,
    [thaiSegment(query)],
  );
  return rows.map((row) => row.id);
}

describe('Thai search segmentation', () => {
  // Feature: block-pages-backend, Property 45: Thai segmentation round trip for search
  it('finds a block by any one word of an unspaced Thai word sequence', async () => {
    const owner = await makeActor(ctx);
    const pageId = await newPage(ctx, owner.user.id);
    const api = blockApi(ctx, owner.token);

    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.constantFrom(...THAI_WORDS), { minLength: 1, maxLength: 3 }),
        fc.nat(),
        fc.constantFrom('text', 'heading', 'toggle'),
        async (words, pick, type) => {
          const text = words.join('');
          const data =
            type === 'text' ? { text } : type === 'heading' ? { level: 1, text } : { title: text, collapsed: false };
          const created = await api.create(pageId, { type, data });
          expect(created.status).toBe(201);

          // Segmentation is deterministic, and the stored search text is the segmented text.
          expect(thaiSegment(text)).toBe(thaiSegment(text));
          const { rows } = await ctx.pool.query<{ searchText: string }>(
            'SELECT search_text AS "searchText" FROM blocks WHERE id = $1',
            [created.body.id],
          );
          expect(rows[0]!.searchText).toBe(thaiSegment(text));

          const word = words[pick % words.length]!;
          expect(await matches(word)).toContain(created.body.id);
        },
      ),
      { numRuns: 100 },
    );
  });

  it('does not match a word that is absent from the text', async () => {
    const owner = await makeActor(ctx);
    const pageId = await newPage(ctx, owner.user.id);
    const created = await blockApi(ctx, owner.token).text(pageId, 'แมวสุนัข');
    expect(await matches('รถไฟ')).not.toContain(created.body.id);
    expect(await matches('แมว')).toContain(created.body.id);
  });
});
