/**
 * Libellés dérivés d'une frame, pour le rail du mode deck.
 */

/**
 * Préfixes posés par "Prepare for Slides" sur les copies qu'il crée (voir
 * `SLIDES_READY_PREFIX` / `TEMPLATE_READY_PREFIX` dans code.ts). Identiques
 * sur toutes les copies, ils n'aident pas à reconnaître une frame et
 * mangeraient la moitié des 150 px de nom du rail.
 */
const READY_PREFIXES = ['[Slides Ready] ', '[Template Ready] '];

/** Nom de la frame tel qu'affiché dans le rail : sans le préfixe de copie. Le nom Figma complet reste dans l'infobulle. */
export function displayFrameName(name: string): string {
  for (const prefix of READY_PREFIXES) {
    if (name.startsWith(prefix)) return name.slice(prefix.length);
  }
  return name;
}

/** Ratio d'une vignette quand la frame n'a pas de taille exploitable : le 16:9 par défaut de Slides. */
const DEFAULT_THUMB_RATIO = 16 / 9;

/**
 * Variable CSS `--f2s-thumb-ratio` d'une vignette du rail : le ratio de la frame
 * elle-même, pour que la vignette épouse son aperçu au lieu de poser des bandes
 * autour dans un cadre 16:9 que le rendu final n'a pas.
 */
export function thumbRatioStyle(frame: { width: number; height: number }): Record<string, string> {
  const ratio = frame.width > 0 && frame.height > 0 ? frame.width / frame.height : DEFAULT_THUMB_RATIO;
  return { '--f2s-thumb-ratio': String(ratio) };
}
