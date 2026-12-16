import { z, ZodError, ZodTypeAny } from 'zod';
import { ErrorDetail, ValidationError } from './errors';
import { boundedText, isUuid } from './text';
import { thaiSegment } from './thai';

export const BLOCK_TYPES = ['heading', 'text', 'post', 'image', 'checklist', 'toggle'] as const;
export type BlockType = (typeof BLOCK_TYPES)[number];

/**
 * Limits from Requirement 11, plus upper bounds the requirements leave open
 * (post title and body, tag, alt, caption, checklist item and toggle title).
 * Those keep every stored field bounded; they are documented in the README.
 */
export const LIMITS = {
  headingText: 200,
  text: 10_000,
  postTitle: 200,
  postBody: 10_000,
  postTags: 5,
  tag: 50,
  imageAlt: 500,
  imageCaption: 1_000,
  checklistItems: 50,
  checklistItemText: 1_000,
  toggleTitle: 200,
} as const;

const LEVEL_RULE = 'must be an integer between 1 and 3';
const level = z
  .number({ required_error: 'is required', invalid_type_error: LEVEL_RULE })
  .int(LEVEL_RULE)
  .min(1, LEVEL_RULE)
  .max(3, LEVEL_RULE);

const flag = z.boolean({ required_error: 'is required', invalid_type_error: 'must be a boolean' });

const heading = z.object({ level, text: boundedText(0, LIMITS.headingText, 'text') }).strict();

const text = z.object({ text: boundedText(0, LIMITS.text, 'text') }).strict();

/**
 * `authorName` and `createdAt` are server-owned (Req 11.9, 11.10). They are
 * accepted so clients can send back what they read, then discarded.
 */
const post = z
  .object({
    title: boundedText(1, LIMITS.postTitle, 'title').refine((value) => value.trim().length > 0, {
      message: 'must not be empty',
    }),
    body: boundedText(0, LIMITS.postBody, 'body').default(''),
    tags: z
      .array(boundedText(1, LIMITS.tag, 'tag'), { invalid_type_error: 'must be an array of strings' })
      .max(LIMITS.postTags, `must have at most ${LIMITS.postTags} tags`)
      .default([]),
    authorName: z.unknown().optional(),
    createdAt: z.unknown().optional(),
  })
  .strict()
  .transform(({ authorName: _author, createdAt: _created, ...rest }) => rest);

/** `url` is derived from `imageId` by the server and never taken from the client (Req 12.6). */
const image = z
  .object({
    imageId: z
      .string({ required_error: 'is required', invalid_type_error: 'must be a string' })
      .refine(isUuid, { message: 'must be the identifier of an uploaded image' }),
    alt: boundedText(0, LIMITS.imageAlt, 'alt').default(''),
    caption: boundedText(0, LIMITS.imageCaption, 'caption').default(''),
    url: z.unknown().optional(),
  })
  .strict()
  .transform(({ url: _url, ...rest }) => rest);

const checklist = z
  .object({
    items: z
      .array(
        z
          .object({ text: boundedText(0, LIMITS.checklistItemText, 'text'), done: flag })
          .strict(),
        { required_error: 'is required', invalid_type_error: 'must be an array' },
      )
      .max(LIMITS.checklistItems, `must have at most ${LIMITS.checklistItems} items`),
  })
  .strict();

const toggle = z
  .object({ title: boundedText(0, LIMITS.toggleTitle, 'title'), collapsed: flag.default(false) })
  .strict();

const SCHEMAS = { heading, text, post, image, checklist, toggle } satisfies Record<BlockType, ZodTypeAny>;

/** What a client may send per type, after server-owned fields are discarded. */
export type ClientBlockData = {
  heading: z.infer<typeof heading>;
  text: z.infer<typeof text>;
  post: z.infer<typeof post>;
  image: z.infer<typeof image>;
  checklist: z.infer<typeof checklist>;
  toggle: z.infer<typeof toggle>;
};

/** What is stored, with the server-owned fields filled in. */
export type StoredBlockData = {
  heading: ClientBlockData['heading'];
  text: ClientBlockData['text'];
  post: ClientBlockData['post'] & { authorName: string; createdAt: string };
  image: ClientBlockData['image'] & { url: string };
  checklist: ClientBlockData['checklist'];
  toggle: ClientBlockData['toggle'];
};

export function isBlockType(value: unknown): value is BlockType {
  return typeof value === 'string' && (BLOCK_TYPES as readonly string[]).includes(value);
}

/** Field paths are prefixed with `data`, and each unknown key gets its own entry. */
function blockIssues(error: ZodError): ErrorDetail[] {
  return error.issues.flatMap((issue) => {
    const field = ['data', ...issue.path].join('.');
    if (issue.code === 'unrecognized_keys') {
      return issue.keys.map((key) => ({ field: `${field}.${key}`, rule: 'is not an allowed field' }));
    }
    if (issue.path.length === 0 && issue.code === 'invalid_type') {
      return [{ field, rule: 'must be an object' }];
    }
    return [{ field, rule: issue.message }];
  });
}

/**
 * Validates block data against the strict schema of its type and returns the
 * client-owned fields. Throws a 400 naming each invalid field and rule.
 */
export function parseBlockData<T extends BlockType>(type: T, data: unknown): ClientBlockData[T] {
  const result = SCHEMAS[type].safeParse(data);
  if (!result.success) throw new ValidationError(blockIssues(result.error));
  return result.data as ClientBlockData[T];
}

/** The searchable text of a block, before segmentation. */
export function extractSearchText(type: BlockType, data: unknown): string {
  const d = data as Record<string, any>;
  switch (type) {
    case 'heading':
    case 'text':
      return d.text ?? '';
    case 'post':
      return [d.title, d.body, ...(d.tags ?? [])].filter(Boolean).join(' ');
    case 'image':
      return [d.alt, d.caption].filter(Boolean).join(' ');
    case 'checklist':
      return (d.items ?? []).map((item: { text: string }) => item.text).filter(Boolean).join(' ');
    case 'toggle':
      return d.title ?? '';
  }
}

/** The value stored in `blocks.search_text`: extracted and word-segmented. */
export function searchTextFor(type: BlockType, data: unknown): string {
  return thaiSegment(extractSearchText(type, data));
}
