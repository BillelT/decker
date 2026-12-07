import type { CalibrationData, IRDocument } from '@figma-to-slides/shared';
import {
  chunkBatchesForApi,
  mapDocumentToBatches,
  planTemplateLayouts,
  THEME_BATCH_SOURCE_ID,
  type AssetUrlResolver,
  type RequestBatch,
  type TemplateLayoutContext,
} from '../mapper/index.js';
import { applyBatch, createPresentation } from '../slides/client.js';
import { clearJobCancel, getJob, isJobCancelRequested, pendingBatchIds, updateBatchStatus, updateJob, type JobRecord } from './jobStore.js';

/**
 * Applique une liste de lots un par un (jamais de fusion, spec §5.4), sans
 * qu'un échec sur une slide n'annule les autres (spec §8 Phase 3, critère
 * de reprise ciblée) : on continue et on marque le lot `failed`. Partagé
 * entre le premier passage (`runExportJob`) et la reprise ciblée
 * (`retryExportJob`) — même comportement lot par lot dans les deux cas.
 *
 * Un lot `batchUpdate` Google Slides est appliqué de façon transactionnelle
 * (tout ou rien) : un lot `failed` n'a donc RIEN créé côté présentation,
 * rejouer le même lot (mêmes `objectId`) à la reprise est donc sûr — pas de
 * risque de doublon ni de collision d'id.
 *
 * L'annulation se vérifie avant chaque lot : la slide en cours d'écriture
 * se termine, les suivantes ne partent pas et restent `pending`.
 */
async function applyBatches(
  jobId: string,
  presentationId: string,
  batches: RequestBatch[],
  accessToken: string,
  frameNameBySlideId: Map<string, string>,
): Promise<{ failedSlideNames: string[]; canceled: boolean }> {
  const failedSlideNames: string[] = [];
  for (const batch of batches) {
    if (await isJobCancelRequested(jobId)) return { failedSlideNames, canceled: true };
    try {
      await applyBatch(accessToken, presentationId, batch);
      await updateBatchStatus(jobId, batch.sourceSlideId, 'applied');
    } catch (err) {
      const frameName = frameNameBySlideId.get(batch.sourceSlideId) ?? batch.sourceSlideId;
      failedSlideNames.push(frameName);
      await updateBatchStatus(jobId, batch.sourceSlideId, 'failed', `Slide "${frameName}": ${(err as Error).message}`);
    }
  }
  return { failedSlideNames, canceled: false };
}


function failureSummary(failedSlideNames: string[], verb: string): string {
  return `${failedSlideNames.length} slide(s) ${verb} (${failedSlideNames.join(', ')}). See the per-slide errors for details.`;
}

/**
 * Spec §5.4 — exécute les lots d'un job, un par slide, sans jamais scinder
 * une slide entre deux appels `batchUpdate`. Un échec sur une slide
 * n'annule pas les autres (spec §8 Phase 3, critère de reprise ciblée) :
 * on continue et on marque ce lot `failed` pour permettre une reprise
 * ultérieure ciblée sur les lots non `applied`.
 */
export async function runExportJob(
  job: JobRecord,
  doc: IRDocument,
  accessToken: string,
  resolveAssetUrl: AssetUrlResolver,
  calibration: CalibrationData,
): Promise<void> {
  await updateJob(job.id, { status: 'running' });

  try {
    // Annulé avant même le premier appel à Google (upload encore en cours
    // côté plugin, ou clic très rapide) : rien n'est créé dans le Drive.
    if (await isJobCancelRequested(job.id)) {
      await updateJob(job.id, { status: 'canceled' });
      return;
    }

    // Document réellement mappé : sa taille de slide est alignée sur la page
    // que Slides a créée (voir plus bas), pas sur celle qu'on avait demandée.
    let workDoc = doc;
    let presentationId = doc.targetPresentationId;
    let defaultSlideObjectId: string | undefined;
    let masterObjectId: string | undefined;
    let templateLayouts: TemplateLayoutContext | undefined;
    const isTemplate = doc.kind === 'template' || !!doc.theme;

    if (!presentationId) {
      const created = await createPresentation(accessToken, doc.presentationTitle, doc.slideSize, { importCustomPageSize: isTemplate ? (process.env.ENABLE_CUSTOM_PAGE_SIZE_TEMPLATE ? 'template' : undefined) : 'deck' });
      presentationId = created.presentationId;
      const actual = created.pageSizePt;
      if (actual && (Math.abs(actual.widthPt - doc.slideSize.widthPt) > 0.5 || Math.abs(actual.heightPt - doc.slideSize.heightPt) > 0.5)) {
        // Slides a ignoré le pageSize demandé (souvent du 16:9 par défaut) :
        // sans ce recalage, le contenu mis à l'échelle d'une page 4:3
        // déborde de la vraie page, plus basse. On le cale sur la vraie page
        // (bandes vides possibles, mais plus rien ne dépasse).
        workDoc = { ...doc, slideSize: actual };
      }
      defaultSlideObjectId = created.firstSlideObjectId;
      masterObjectId = created.masterObjectId;
      // Mode template : chaque frame est écrite sur un layout natif, ses
      // rôles sur les vrais placeholders (mapper/templateLayouts.ts). Le
      // plan est persisté avec le job pour qu'une reprise réécrive les
      // mêmes layouts.
      if (isTemplate) {
        templateLayouts = {
          layouts: created.layouts,
          plan: planTemplateLayouts(workDoc.slides, created.layouts, workDoc.masterSlideId),
          masterPlaceholderIds: created.masterPlaceholderIds,
          masterTitle: created.masterTitle,
          masterBody: created.masterBody,
        };
      }
      // Persisté sur le job (pas seulement gardé en variable locale) : sans
      // ça, `retryExportJob` n'a aucun moyen de reconstruire le lot thème
      // via `mapDocumentToBatches` en cas de reprise (audit 2026-08).
      // `doc` repart avec le job si sa taille a été recalée : la reprise doit mapper sur la même page.
      await updateJob(job.id, { presentationId, presentationUrl: presentationUrl(presentationId), masterObjectId, templateLayouts, ...(workDoc !== doc ? { doc: workDoc } : {}) });
    }

    const batches = mapDocumentToBatches(workDoc, resolveAssetUrl, calibration, masterObjectId, templateLayouts);
    // Spec §5.4 : une slide = un lot indivisible ; on applique lot par lot
    // (chunkBatchesForApi ne serait utile que si l'API supportait la fusion
    // de plusieurs slides dans un seul batchUpdate sans risque partiel —
    // ici on l'utilise seulement pour documenter le regroupement logique).
    void chunkBatchesForApi;

    // Un `batch.error` nu ("Slides API 400 on …") n'identifie pas QUELLE
    // slide a échoué — le nom de frame Figma est le repère que l'utilisateur
    // du plugin connaît, on le préfixe donc à chaque erreur de lot. Le lot
    // spécial d'écriture du thème (audit 2026-08, `mapper/theme.ts`) n'est
    // pas une slide : nom lisible dédié plutôt que l'id technique brut.
    const frameNameBySlideId = new Map(doc.slides.map((s) => [s.sourceNodeId, s.frameName]));
    frameNameBySlideId.set(THEME_BATCH_SOURCE_ID, 'Theme (Master colors)');
    const { failedSlideNames, canceled } = await applyBatches(job.id, presentationId, batches, accessToken, frameNameBySlideId);
    const anyFailed = failedSlideNames.length > 0;

    // Spec §11.14 : la présentation nouvellement créée a une slide vide par
    // défaut — la supprimer une fois qu'au moins une slide réelle existe.
    // Après une annulation aussi, dès qu'une slide a été écrite : la
    // présentation partielle reste propre.
    const someApplied = canceled && (await getJob(job.id))?.batches.some((b) => b.status === 'applied');
    if (defaultSlideObjectId && (canceled ? someApplied : !anyFailed)) {
      await applyBatch(accessToken, presentationId, {
        sourceSlideId: '__default__',
        requests: [{ deleteObject: { objectId: defaultSlideObjectId } }],
      }).catch(() => undefined);
    }

    // Mode template : les layouts natifs qui n'ont reçu aucune frame sont
    // retirés du thème, pour que "Nouvelle diapositive" ne propose que ceux
    // du template. "Vide" reste si une frame a gardé l'ancien chemin (ses
    // slides en dépendent) ; la frame Master, écrite sur le Master, n'en a
    // pas besoin. Un échec ici n'abîme rien : le layout reste.
    if (templateLayouts && !canceled) {
      const used = new Set(Object.values(templateLayouts.plan).map((a) => a.layoutId));
      const keepBlank = doc.slides.some((slide) => slide.sourceNodeId !== doc.masterSlideId && !templateLayouts!.plan[slide.sourceNodeId]);
      for (const layout of templateLayouts.layouts) {
        if (used.has(layout.objectId) || (keepBlank && layout.name.toUpperCase() === 'BLANK')) continue;
        await applyBatch(accessToken, presentationId, { sourceSlideId: '__layout__', requests: [{ deleteObject: { objectId: layout.objectId } }] }).catch(() => undefined);
      }
      // Puis le numéro de slide du Master : plus aucun layout restant ne
      // l'utilise. Un échec ici ne gêne rien.
      for (const objectId of templateLayouts.masterPlaceholderIds ?? []) {
        await applyBatch(accessToken, presentationId, { sourceSlideId: '__master__', requests: [{ deleteObject: { objectId } }] }).catch(() => undefined);
      }
    }

    if (canceled) {
      await updateJob(job.id, { status: 'canceled', error: undefined });
      return;
    }
    await updateJob(job.id, {
      status: anyFailed ? 'failed' : 'done',
      error: anyFailed ? failureSummary(failedSlideNames, 'failed') : undefined,
      // Export réussi : plus rien à reprendre, on ne garde pas le contenu du design.
      ...(anyFailed ? {} : { doc: undefined }),
    });
  } catch (err) {
    await updateJob(job.id, { status: 'failed', error: (err as Error).message });
    throw err;
  }
}

/**
 * Reprise ciblée (spec §7.0.6, §8 Phase 3) : rejoue UNIQUEMENT les lots
 * encore non `applied` d'un job déjà conclu, sur la présentation déjà créée
 * par `runExportJob` — jamais de nouvelle présentation, jamais de replay
 * des lots déjà réussis. Suppose que l'appelant a vérifié `job.presentationId`
 * (rien à reprendre sans présentation existante : la création elle-même a
 * échoué, il faut relancer un export complet depuis le plugin).
 */
export async function retryExportJob(
  job: JobRecord,
  doc: IRDocument,
  accessToken: string,
  resolveAssetUrl: AssetUrlResolver,
  calibration: CalibrationData,
): Promise<void> {
  const presentationId = job.presentationId;
  if (!presentationId) throw new Error('retryExportJob: job has no presentationId, nothing to retry against.');

  await clearJobCancel(job.id);
  await updateJob(job.id, { status: 'running' });

  try {
    const pendingIds = await pendingBatchIds(job.id);
    // Remis à `pending` (plutôt que laissés `failed`) AVANT de rejouer quoi
    // que ce soit : `exportCursorFromBatches` côté UI (ui/exportCursor.ts)
    // déduit la frame en cours du premier lot `pending` — sans ce reset, le
    // polling pendant la reprise ne verrait plus aucun lot `pending` (les
    // lots à reprendre sont encore marqués `failed` du passage précédent)
    // et la barre de progression resterait figée jusqu'à la conclusion.
    for (const id of pendingIds) {
      await updateBatchStatus(job.id, id, 'pending');
    }
    const pendingIdSet = new Set(pendingIds);
    // `job.masterObjectId` (persisté par `runExportJob` au moment de la
    // création de la présentation) est nécessaire pour que le lot thème
    // soit reconstruit ici — sans lui, `mapDocumentToBatches` l'omet
    // silencieusement et un lot thème `failed`/`pending` ne serait jamais
    // rejoué (audit 2026-08).
    const batches = mapDocumentToBatches(doc, resolveAssetUrl, calibration, job.masterObjectId, job.templateLayouts).filter((b) => pendingIdSet.has(b.sourceSlideId));
    const frameNameBySlideId = new Map(doc.slides.map((s) => [s.sourceNodeId, s.frameName]));
    frameNameBySlideId.set(THEME_BATCH_SOURCE_ID, 'Theme (Master colors)');
    const { failedSlideNames, canceled } = await applyBatches(job.id, presentationId, batches, accessToken, frameNameBySlideId);
    const stillFailed = failedSlideNames.length > 0;

    if (canceled) {
      await updateJob(job.id, { status: 'canceled', error: undefined });
      return;
    }
    await updateJob(job.id, {
      status: stillFailed ? 'failed' : 'done',
      error: stillFailed ? failureSummary(failedSlideNames, 'still failing') : undefined,
      // Reprise terminée sans échec : le contenu du design n'a plus de raison d'être conservé.
      ...(stillFailed ? {} : { doc: undefined }),
    });
  } catch (err) {
    await updateJob(job.id, { status: 'failed', error: (err as Error).message });
    throw err;
  }
}

function presentationUrl(presentationId: string): string {
  return `https://docs.google.com/presentation/d/${presentationId}/edit`;
}
