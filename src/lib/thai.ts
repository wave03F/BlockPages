/**
 * Thai has no spaces between words, and PostgreSQL's text search cannot split
 * it. Text is therefore word-segmented here, with the ICU dictionary that ships
 * with Node, before it is indexed or queried. Both sides use this function, so
 * documents and queries tokenize identically (Req 19.4, 19.11).
 */

const segmenter = new Intl.Segmenter('th', { granularity: 'word' });

/**
 * Returns the word-like segments of `text` joined by single spaces.
 * Punctuation and whitespace segments are dropped; Latin words, digits and
 * Thai words are all kept, so mixed-language text works the same way.
 */
export function thaiSegment(text: string): string {
  const words: string[] = [];
  for (const { segment, isWordLike } of segmenter.segment(text)) {
    if (isWordLike) words.push(segment);
  }
  return words.join(' ');
}

/** A phrase whose correct segmentation is known: "ภาษา" (language) + "ไทย" (Thai). */
const SELF_CHECK_PHRASE = 'ภาษาไทย';

/**
 * True when the runtime's ICU data can split Thai. A Node build with
 * small-icu returns the phrase as one segment, which would make Thai search
 * match whole runs of text only.
 */
export function thaiSegmentationAvailable(): boolean {
  return thaiSegment(SELF_CHECK_PHRASE).split(' ').length > 1;
}

/** Startup self-check. Logs a warning instead of failing, because search still works for spaced text. */
export function checkThaiSegmentation(logger: { warn(msg: string): void }): boolean {
  const available = thaiSegmentationAvailable();
  if (!available) {
    logger.warn('Intl.Segmenter cannot split Thai text; Thai search will only match whole phrases. Use a Node build with full ICU.');
  }
  return available;
}
