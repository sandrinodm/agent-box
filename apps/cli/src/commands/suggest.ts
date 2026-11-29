/**
 * Maximum Levenshtein edit distance allowed when suggesting a close match for a mistyped word.
 */
const MAX_SUGGESTION_DISTANCE = 2;

/**
 * Returns the candidate closest to a mistyped word, or undefined when none is close enough. A
 * case-only difference always matches; otherwise the edit distance must be at most two and smaller
 * than the word itself, so short words do not match everything.
 */
export const closestMatch = (
  input: string,
  candidates: ReadonlyArray<string>,
): string | undefined => {
  const lower = input.toLowerCase();
  const exact = candidates.find((candidate) => candidate.toLowerCase() === lower);
  if (exact !== undefined) {
    return exact;
  }

  let best: string | undefined;
  let bestDistance = MAX_SUGGESTION_DISTANCE + 1;
  for (const candidate of candidates) {
    const distance = editDistance(lower, candidate.toLowerCase());
    if (distance < bestDistance && distance < input.length) {
      best = candidate;
      bestDistance = distance;
    }
  }

  return best;
};

/**
 * Formats a " Did you mean X?" suffix, or an empty string when nothing is close.
 */
export const didYouMean = (input: string, candidates: ReadonlyArray<string>): string => {
  const match = closestMatch(input, candidates);
  return match === undefined ? '' : ` Did you mean ${match}?`;
};

/**
 * Computes the Levenshtein edit distance (single-character insertions, deletions, and
 * substitutions) between two strings.
 */
function editDistance(left: string, right: string): number {
  let previous = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let row = 1; row <= left.length; row++) {
    const current = [row];
    for (let column = 1; column <= right.length; column++) {
      const substitution = left[row - 1] === right[column - 1] ? 0 : 1;
      current.push(
        Math.min(
          (previous[column] ?? 0) + 1,
          (current[column - 1] ?? 0) + 1,
          (previous[column - 1] ?? 0) + substitution,
        ),
      );
    }

    previous = current;
  }

  return previous[right.length] ?? 0;
}
