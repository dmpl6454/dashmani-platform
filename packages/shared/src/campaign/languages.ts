/**
 * Content languages of a bookable page ("this page posts in Hindi and Marathi"). The page's
 * creator picks them (or staff, for our own pages); brands filter the account picker by them.
 *
 * Codes are stored, labels are shown. Pure: import by module path.
 */

export const CONTENT_LANGUAGES = [
  { code: "hi", label: "Hindi" },
  { code: "en", label: "English" },
  { code: "bn", label: "Bengali" },
  { code: "mr", label: "Marathi" },
  { code: "te", label: "Telugu" },
  { code: "ta", label: "Tamil" },
  { code: "gu", label: "Gujarati" },
  { code: "kn", label: "Kannada" },
  { code: "ml", label: "Malayalam" },
  { code: "pa", label: "Punjabi" },
  { code: "or", label: "Odia" },
  { code: "ur", label: "Urdu" },
  { code: "bho", label: "Bhojpuri" },
  { code: "as", label: "Assamese" },
  { code: "other", label: "Other" },
] as const;

export type ContentLanguage = (typeof CONTENT_LANGUAGES)[number]["code"];

export const CONTENT_LANGUAGE_CODES: readonly string[] = CONTENT_LANGUAGES.map((l) => l.code);

/** A page mixes at most this many languages (more than that says nothing to a brand). */
export const MAX_PAGE_LANGUAGES = 4;

const LABELS = new Map<string, string>(CONTENT_LANGUAGES.map((l) => [l.code, l.label]));

export function languageLabel(code: string): string {
  return LABELS.get(code) ?? code;
}

/** Known codes only, no repeats, in the list's own order, at most MAX_PAGE_LANGUAGES. */
export function normalizeLanguages(input: ReadonlyArray<string> | null | undefined): string[] {
  const wanted = new Set((input ?? []).map((c) => String(c).trim().toLowerCase()));
  return CONTENT_LANGUAGE_CODES.filter((c) => wanted.has(c)).slice(0, MAX_PAGE_LANGUAGES);
}

/** "Hindi, Marathi" — for a row of text. Empty when none are set. */
export function languagesText(codes: ReadonlyArray<string> | null | undefined): string {
  return normalizeLanguages(codes).map(languageLabel).join(", ");
}
