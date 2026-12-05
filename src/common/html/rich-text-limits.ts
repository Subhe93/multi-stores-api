/**
 * Size limits of rich-text HTML fields (M176, review R10).
 *
 * `RTE_DESCRIPTION_MAX_CHARS` caps ONE locale of a product or custom-product
 * description (the HTML, tags included). It is far above any real
 * description (long imported ones are in the tens of thousands) and exists
 * so a save has a known upper bound; the JSON body limit of the write routes
 * (`common/http/json-body-limit.ts`) is sized from it for six locales.
 */
export const RTE_DESCRIPTION_MAX_CHARS = 100_000;
