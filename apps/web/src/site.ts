/**
 * Links that the page shows once they exist.
 *
 * Each key matches a `data-site-link="..."` attribute in index.html. While a
 * value is `null` the link stays hidden, so the page never points at a
 * placeholder. Set a full `https://` URL to switch a link on.
 */
export const SITE_LINKS: Readonly<Record<"extension" | "source", string | null>> = {
  /** Where to get the modified Better Lyrics build that has the external display feature. */
  extension: null,
  /** The project's source code. */
  source: null,
};
