// What the user may be told of a graphic. It has no dependencies.

/**
 * All that a preview page can have the user told. A graphic can come from anybody, and the app says
 * these as its own, so what a page sends is shown only if it is one of them, to the letter.
 */
export const PAGE_PROBLEMS = {
  /** Said in place of whatever is not on this list. */
  any: "This graphic has a problem.",
  script: "One of this graphic's scripts has an error.",
  missing: "One of this graphic's pictures is missing.",
  slowPicture: "One of this graphic's pictures took too long to load.",
  slowFont: "One of this graphic's fonts took too long to load.",
  waits: "It took too long, as the graphic waits for something that never comes.",
  late: "The graphic did not get ready to be drawn in time.",
  empty: "There is nothing to draw in this graphic.",
  tooBusy:
    "The computer was too busy to load the graphic in time. The graphic itself is probably all right. Try again when fewer programs are running.",
} as const;

/** What to show for something that a page has said. */
export function ownSentence(said: unknown): string {
  return Object.values(PAGE_PROBLEMS).find((own) => own === said) ?? PAGE_PROBLEMS.any;
}
