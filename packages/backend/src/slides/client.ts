import type { RequestBatch, SlidesRequest } from '../mapper/index.js';
import type { LayoutPlaceholder, NativeLayout } from '../mapper/templateLayouts.js';

const API_BASE = 'https://slides.googleapis.com/v1';
const RETRYABLE_STATUS = new Set([429, 500, 503]);
const MAX_ATTEMPTS = 5;
const BASE_DELAY_MS = 1000;
const MAX_DELAY_MS = 32_000;

export class SlidesApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly body: unknown,
  ) {
    super(message);
  }
}

/** Spec §5.4 RÈGLE — backoff exponentiel + jitter, 5 tentatives, base 1s, plafond 32s. */
async function withRetry<T>(fn: () => Promise<T>, isRetryableStatus: (status: number) => boolean): Promise<T> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastError = err;
      const status = err instanceof SlidesApiError ? err.status : undefined;
      if (attempt === MAX_ATTEMPTS || status === undefined || !isRetryableStatus(status)) {
        throw err;
      }
      const delay = Math.min(MAX_DELAY_MS, BASE_DELAY_MS * 2 ** (attempt - 1));
      const jitter = Math.random() * delay * 0.25;
      await sleep(delay + jitter);
    }
  }
  throw lastError;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function callApi<T>(accessToken: string, path: string, init: RequestInit = {}): Promise<T> {
  return withRetry(async () => {
    const res = await fetch(`${API_BASE}${path}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
        ...init.headers,
      },
    });
    if (!res.ok) {
      const body = await res.json().catch(() => undefined);
      // `body` porte déjà le detail Google (`error.message`), mais rien ne
      // l'incluait dans `.message` — le client ne voyait donc jamais que le
      // code HTTP nu, sans la vraie raison du rejet (ex. quel champ précis
      // d'une requête `createImage`/`createShape` est invalide).
      const detail = (body as { error?: { message?: string } } | undefined)?.error?.message;
      const message = detail ? `Slides API ${res.status} on ${path}: ${detail}` : `Slides API ${res.status} on ${path}`;
      throw new SlidesApiError(message, res.status, body);
    }
    return (await res.json()) as T;
  }, (status) => RETRYABLE_STATUS.has(status));
}

/** Taille de repli d'un placeholder sans taille déclarée (1 pouce, en EMU) : n'arrive pas en pratique. */
const EMU_DEFAULT = 914400;

export async function createPresentation(
  accessToken: string,
  title: string,
  pageSizePt?: { widthPt: number; heightPt: number },
): Promise<{
  presentationId: string;
  firstSlideObjectId: string;
  masterObjectId: string;
  masterAndLayoutElementIds: string[];
  masterPlaceholderIds: string[];
  masterTitle?: LayoutPlaceholder;
  masterBody?: LayoutPlaceholder;
  layouts: NativeLayout[];
  /** Taille de page réellement créée par Slides (peut différer de celle demandée, voir plus bas). */
  pageSizePt?: { widthPt: number; heightPt: number };
}> {
  // Le pageSize (comme le ratio d'aspect de la présentation entière) ne se
  // règle qu'à la création — la Slides API n'a aucune requête batchUpdate
  // pour le modifier après coup. Sans ça, une frame Figma qui n'est pas en
  // 16:9 (le défaut Slides, 720x405pt) est réduite à l'échelle et
  // centrée dans ce format par `computeScale`, laissant des bandes vides.
  const pageSize = pageSizePt
    ? {
        width: { magnitude: pageSizePt.widthPt, unit: 'PT' },
        height: { magnitude: pageSizePt.heightPt, unit: 'PT' },
      }
    : undefined;
  // `presentations.create` renvoie la ressource `Presentation` complète
  // (masters/layouts inclus, pas juste les slides) — pas besoin d'un
  // second appel `getPresentation` pour récupérer l'id du Master (audit
  // 2026-08, mode template : voir `mapper/theme.ts`).
  type PageWithElements = {
    objectId: string;
    layoutProperties?: { name?: string };
    pageElements?: {
      objectId: string;
      size?: { width?: { magnitude?: number }; height?: { magnitude?: number } };
      transform?: { translateX?: number };
      shape?: { placeholder?: { type?: string; index?: number }; text?: { textElements?: { endIndex?: number }[] } };
    }[];
  };
  const body = await callApi<{
    presentationId: string;
    slides: { objectId: string }[];
    masters: PageWithElements[];
    layouts?: PageWithElements[];
    pageSize?: { width?: { magnitude?: number; unit?: string }; height?: { magnitude?: number; unit?: string } };
  }>(
    accessToken,
    '/presentations',
    { method: 'POST', body: JSON.stringify({ title, ...(pageSize ? { pageSize } : {}) }) },
  );
  // Placeholders par défaut du Master et des layouts ("Cliquez ici pour
  // modifier le style du titre du thème", "Premier niveau"…), à vider en
  // mode template (voir `clearMasterAndLayoutElements`).
  const masterAndLayoutElementIds = [...body.masters, ...(body.layouts ?? [])].flatMap((page) => (page.pageElements ?? []).map((el) => el.objectId));
  // Layouts natifs et leurs placeholders (tailles en EMU, unité par
  // défaut de la ressource) : le mode template écrit ses frames dessus
  // (mapper/templateLayouts.ts).
  const toPlaceholder = (el: NonNullable<PageWithElements['pageElements']>[number]): LayoutPlaceholder => {
    const textElements = el.shape?.text?.textElements ?? [];
    const end = textElements.length > 0 ? (textElements[textElements.length - 1].endIndex ?? 0) : 0;
    return {
      objectId: el.objectId,
      type: el.shape!.placeholder!.type!,
      index: el.shape!.placeholder!.index ?? 0,
      widthEmu: el.size?.width?.magnitude ?? EMU_DEFAULT,
      heightEmu: el.size?.height?.magnitude ?? EMU_DEFAULT,
      translateXEmu: el.transform?.translateX ?? 0,
      // Le dernier caractère d'un texte Slides est toujours le saut de
      // ligne final, qui ne se supprime pas.
      textLength: Math.max(0, end - 1),
    };
  };
  const layouts: NativeLayout[] = (body.layouts ?? []).map((page) => ({
    objectId: page.objectId,
    name: page.layoutProperties?.name ?? '',
    placeholders: (page.pageElements ?? []).filter((el) => el.shape?.placeholder?.type).map(toPlaceholder),
  }));
  const masterTitleElement = (body.masters[0]?.pageElements ?? []).find((el) => el.shape?.placeholder?.type === 'TITLE');
  const masterBodyElement = (body.masters[0]?.pageElements ?? []).find((el) => el.shape?.placeholder?.type === 'BODY');
  // La doc de `presentations.create` précise que les champs autres que le
  // titre sont ignorés : Slides peut donc créer du 16:9 (720x405pt) même
  // quand un autre `pageSize` a été demandé. On renvoie la taille réelle
  // pour que le mapper place le contenu dans la page qui existe vraiment.
  const toPt = (d?: { magnitude?: number; unit?: string }): number | undefined =>
    d?.magnitude === undefined ? undefined : d.unit === 'PT' ? d.magnitude : d.magnitude / 12700;
  const actualWidthPt = toPt(body.pageSize?.width);
  const actualHeightPt = toPt(body.pageSize?.height);
  return {
    ...(actualWidthPt && actualHeightPt ? { pageSizePt: { widthPt: actualWidthPt, heightPt: actualHeightPt } } : {}),
    presentationId: body.presentationId,
    firstSlideObjectId: body.slides[0].objectId,
    masterObjectId: body.masters[0].objectId,
    masterAndLayoutElementIds,
    // Le titre et le corps du Master ne se suppriment pas : les titres,
    // sous-titres et corps des layouts en héritent, et les supprimer leur
    // fait perdre leur style (17 octobre : sous-titres repassés en noir).
    // Ils sont cachés à la place (mapper/templateLayouts.ts).
    masterTitle: masterTitleElement ? toPlaceholder(masterTitleElement) : undefined,
    masterBody: masterBodyElement ? toPlaceholder(masterBodyElement) : undefined,
    // Le numéro de slide ("#" en bas à droite, absent des frames Figma).
    masterPlaceholderIds: body.masters.flatMap((page) =>
      (page.pageElements ?? []).filter((el) => el.shape?.placeholder?.type === 'SLIDE_NUMBER').map((el) => el.objectId),
    ),
    layouts,
  };
}

export async function batchUpdate(
  accessToken: string,
  presentationId: string,
  requests: SlidesRequest[],
): Promise<unknown> {
  if (requests.length === 0) return { replies: [] };
  return callApi(accessToken, `/presentations/${presentationId}:batchUpdate`, {
    method: 'POST',
    body: JSON.stringify({ requests }),
  });
}

export async function getPresentation(accessToken: string, presentationId: string): Promise<unknown> {
  return callApi(accessToken, `/presentations/${presentationId}`);
}

export async function getPageThumbnail(
  accessToken: string,
  presentationId: string,
  pageObjectId: string,
): Promise<{ contentUrl: string }> {
  return callApi(
    accessToken,
    `/presentations/${presentationId}/pages/${pageObjectId}/thumbnail?thumbnailProperties.thumbnailSize=LARGE`,
  );
}

/**
 * Applique un ensemble de lots (un par slide, spec §5.4) : chaque lot est un
 * appel `batchUpdate` séparé pour respecter la règle "une slide = un lot
 * minimum indivisible" côté idempotence appelante (voir jobs/runner.ts).
 */
export async function applyBatch(accessToken: string, presentationId: string, batch: RequestBatch): Promise<unknown> {
  return batchUpdate(accessToken, presentationId, batch.requests);
}

/**
 * Mode template : supprime le contenu par défaut de Google Slides sur le
 * Master et les layouts (placeholders de titre, de corps à 9 niveaux, etc.)
 * pour ne laisser que ce que le template apporte. Un seul batchUpdate d'abord ;
 * si l'API en rejette un (placeholder non supprimable), on retombe sur une
 * suppression élément par élément, en ignorant les refus.
 */
export async function clearMasterAndLayoutElements(accessToken: string, presentationId: string, objectIds: string[]): Promise<void> {
  if (objectIds.length === 0) return;
  try {
    await batchUpdate(accessToken, presentationId, objectIds.map((objectId) => ({ deleteObject: { objectId } })));
  } catch {
    for (const objectId of objectIds) {
      await batchUpdate(accessToken, presentationId, [{ deleteObject: { objectId } }]).catch(() => undefined);
    }
  }
}
