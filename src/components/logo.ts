/**
 * The site's logo, drawn once for every place it appears: the header and the
 * docs layout (Logo.astro) and the social cards (src/pages/og/_card.ts).
 * A single-colour isometric box, the "box" in agent-box; each place strokes
 * it with its own text colour. public/favicon.svg is a copy, so change it
 * together with this file.
 */
export const logo = {
  /** The drawing's box; callers size it by height and keep the ratio. */
  width: 64,
  height: 64,
  /** The paths are centre lines, drawn as round-capped, round-joined strokes of this width. */
  strokeWidth: 5,
  paths: [
    // The outline: a hexagon, the cube's silhouette.
    "M32 8L53 20V44L32 56L11 44V20Z",
    // The three inner edges that meet at the front corner.
    "M11 20L32 32L53 20",
    "M32 32V56",
  ],
  /** The word mark set beside the glyph in the header: the command's name. */
  wordmark: "abx",
};
