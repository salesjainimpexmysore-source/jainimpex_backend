// Keep generated regexes small enough for frequent, multi-field product searches.
const MAX_PRODUCT_SEARCH_LENGTH = 100;
const MAX_SEARCH_TOKENS = 6;
const INTENT_SEPARATOR_PATTERN = /[\s\-\/\\._"'()]+/g;
const OPTIONAL_SEPARATOR_PATTERN = String.raw`[\s\-\/\\._"'()]*`;

const VOICE_FILLER_WORDS = new Set([
  "show",
  "me",
  "find",
  "search",
  "for",
  "give",
  "get",
  "please",
  "product",
  "products",
  "item",
  "items",
  "the",
  "a",
  "an",
]);

const SPOKEN_NUMBER_MAP = new Map([
  ["quarter", "1/4"],
  ["one", "1"],
  ["two", "2"],
  ["three", "3"],
  ["four", "4"],
  ["five", "5"],
  ["six", "6"],
  ["seven", "7"],
  ["eight", "8"],
  ["nine", "9"],
  ["ten", "10"],
  ["inches", "inch"],
]);

// Unit/plumbing spoken words -> regex matching stored abbreviations (e.g. 20ltr, 160mtr, .5hp)
const UNIT_REGEX_MAP = new Map([
  ["half", String.raw`(?:1[\s\-\/._]*2|0?\.5|half)`],
  ["liter", String.raw`l(?:i|ee)?t(?:e?r)?s?`],
  ["litre", String.raw`l(?:i|ee)?t(?:e?r)?s?`],
  ["ltr", String.raw`l(?:i|ee)?t(?:e?r)?s?`],
  ["lt", String.raw`l(?:i|ee)?t(?:e?r)?s?`],
  ["meter", String.raw`m(?:e|ee)?t(?:e?r)?s?`],
  ["metre", String.raw`m(?:e|ee)?t(?:e?r)?s?`],
  ["mtr", String.raw`m(?:e|ee)?t(?:e?r)?s?`],
  ["piece", String.raw`p(?:ie)?c(?:e)?s?`],
  ["pc", String.raw`p(?:ie)?c(?:e)?s?`],
  ["kilo", String.raw`k(?:ilo)?g(?:ram)?s?`],
  ["kilogram", String.raw`k(?:ilo)?g(?:ram)?s?`],
  ["kg", String.raw`k(?:ilo)?g(?:ram)?s?`],
]);

// Brand / voice-mishearing aliases
const BRAND_ALIAS_MAP = new Map([
  ["jaguar", String.raw`(?:jaguar|jaquar)`],
  ["jaquar", String.raw`(?:jaquar|jaguar)`],
  ["syntax", String.raw`(?:syntax|sintex)`],
  ["sintex", String.raw`(?:sintex|syntax)`],
  ["sera", String.raw`(?:sera|cera)`],
  ["cera", String.raw`(?:cera|sera)`],
]);

const escapeRegexCharacter = (character) =>
  character.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const normalizeSingularToken = (token) => {
  if (!token || token.length <= 3) return token;
  const lower = token.toLowerCase();
  if (/(ches|shes|xes|zes)$/i.test(lower) && lower.length > 4) {
    return token.slice(0, -2);
  }
  if (lower.endsWith("s") && !/(ss|us|is|bs)$/i.test(lower)) {
    return token.slice(0, -1);
  }
  return token;
};

/**
 * Cleans a raw search or voice-transcript string into normalized search tokens.
 * - Strips voice filler words (only if meaningful words remain)
 * - Maps spoken numbers/units ("one" -> "1", "inches" -> "inch")
 * - Normalizes basic plurals ("bibcocks" -> "bibcock")
 *
 * @param {unknown} search
 * @returns {string[]}
 */
export const tokenizeProductSearch = (search) => {
  if (search === null || search === undefined) return [];
  const raw = String(search)
    .trim()
    .slice(0, MAX_PRODUCT_SEARCH_LENGTH)
    .replace(/[.,!?]+/g, " ");
  if (!raw) return [];

  const rawWords = raw.split(/\s+/).filter(Boolean);
  const nonFiller = rawWords.filter(
    (w) => !VOICE_FILLER_WORDS.has(w.toLowerCase())
  );
  const activeWords = nonFiller.length > 0 ? nonFiller : rawWords;

  return activeWords
    .slice(0, MAX_SEARCH_TOKENS)
    .map((word) => {
      const mapped = SPOKEN_NUMBER_MAP.get(word.toLowerCase()) || word;
      return normalizeSingularToken(mapped);
    })
    .filter(Boolean);
};

/**
 * Builds a case-neutral regex source from literal user input.
 * Whitespace, hyphens, slashes, backslashes, dots, quotes, parentheses, and underscores
 * are ignored in the user's intent and accepted optionally between every remaining character.
 *
 * @param {unknown} search
 * @returns {string|null}
 */
export const buildSeparatorInsensitivePattern = (search) => {
  if (search === null || search === undefined) return null;

  const normalizedSearch = String(search)
    .trim()
    .slice(0, MAX_PRODUCT_SEARCH_LENGTH)
    .replace(INTENT_SEPARATOR_PATTERN, "");

  if (!normalizedSearch) return null;

  return Array.from(normalizedSearch, escapeRegexCharacter).join(
    OPTIONAL_SEPARATOR_PATTERN
  );
};

/**
 * Builds a phonetic + unit-aware regex for a single search token so Indian brand
 * spelling variations ("aashirwad" vs "ashirwad" vs "ashirvad", "klass" vs "class",
 * "20 liter" vs "20ltr", "half" vs ".5") match seamlessly.
 * Pure numeric/code tokens fall back to literal separator-insensitive matching.
 */
export const buildPhoneticSearchPattern = (token) => {
  if (token === null || token === undefined) return null;
  const cleaned = String(token)
    .trim()
    .slice(0, MAX_PRODUCT_SEARCH_LENGTH)
    .replace(INTENT_SEPARATOR_PATTERN, "");
  if (!cleaned) return null;

  const lower = cleaned.toLowerCase();
  if (BRAND_ALIAS_MAP.has(lower)) {
    return BRAND_ALIAS_MAP.get(lower);
  }
  if (UNIT_REGEX_MAP.has(lower)) {
    return UNIT_REGEX_MAP.get(lower);
  }

  // Keep short tokens (<= 2 chars) or tokens with digits sharp/literal
  if (lower.length <= 2 || /\d/.test(lower)) {
    return buildSeparatorInsensitivePattern(cleaned);
  }

  // Normalize ee->i, oo->u before collapsing consecutive duplicate letters (e.g. "kabeeni" -> "kabini", "aashirwad" -> "ashirwad")
  const collapsed = lower
    .replace(/ee/g, "i")
    .replace(/oo/g, "u")
    .replace(/(.)\1+/g, "$1");
  const parts = [];
  for (let i = 0; i < collapsed.length; i += 1) {
    const ch = collapsed[i];
    const next = collapsed[i + 1];

    if (ch === "p" && next === "h") {
      parts.push("(?:ph|f)+");
      i += 1;
    } else if (ch === "s" && next === "h") {
      parts.push("(?:sh|s)+");
      i += 1;
    } else if (ch === "c" && next === "h") {
      parts.push("ch+");
      i += 1;
    } else if (ch === "e" && next === "e") {
      parts.push("(?:ee|i)+");
      i += 1;
    } else if (ch === "f") {
      parts.push("(?:ph|f)+");
    } else if (ch === "s") {
      parts.push("(?:sh|s)+");
    } else if (ch === "v" || ch === "w") {
      parts.push("[vw]+");
    } else if (ch === "c" || ch === "k") {
      parts.push("[ck]+");
    } else if (ch === "i") {
      parts.push("(?:ee|i)+");
    } else if (ch === "u") {
      parts.push("(?:oo|u)+");
    } else if (/[a-z]/.test(ch)) {
      parts.push(`${ch}+`);
    } else {
      parts.push(escapeRegexCharacter(ch));
    }
  }

  return parts.join(OPTIONAL_SEPARATOR_PATTERN);
};

/**
 * Builds explicit MongoDB $or / $and conditions for product identity fields.
 * Supports multi-word queries in any word order and phonetic spelling variations.
 *
 * @param {unknown} search
 * @param {string[]} fields
 * @returns {object[]}
 */
export const buildProductSearchConditions = (search, fields) => {
  if (!Array.isArray(fields) || fields.length === 0) return [];
  const validFields = fields.filter(
    (field) => typeof field === "string" && field.length > 0
  );
  if (validFields.length === 0) return [];

  const tokens = tokenizeProductSearch(search);
  if (tokens.length === 0) return [];

  if (tokens.length === 1) {
    const pattern = buildPhoneticSearchPattern(tokens[0]);
    if (!pattern) return [];
    return validFields.map((field) => ({
      [field]: { $regex: pattern, $options: "i" },
    }));
  }

  const perTokenOrs = tokens
    .map((token) => {
      const pattern = buildPhoneticSearchPattern(token);
      if (!pattern) return null;
      return {
        $or: validFields.map((field) => ({
          [field]: { $regex: pattern, $options: "i" },
        })),
      };
    })
    .filter(Boolean);

  if (perTokenOrs.length === 0) return [];
  return [{ $and: perTokenOrs }];
};
