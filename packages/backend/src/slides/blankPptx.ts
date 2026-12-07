/**
 * Génère un .pptx minimal à une taille de page donnée : une slide vierge
 * (mode deck) ou un thème avec les layouts prédéfinis de Slides (mode template).
 *
 * Pourquoi : la Slides API ne sait pas choisir la taille de page
 * (`presentations.create` ignore `pageSize`, et aucune requête batchUpdate ne
 * la modifie). En revanche, Drive convertit un .pptx importé en présentation
 * Slides en conservant sa taille de page, y compris personnalisée. Voir
 * `createPresentation` dans `client.ts`.
 *
 * Le fichier est assemblé à la main (zip sans compression) pour ne pas
 * ajouter de dépendance : une dizaine de petits fichiers XML.
 */

const EMU_PER_PT = 12700;
/** Limites de PowerPoint pour une taille de page personnalisée (1 à 56 pouces). */
const MIN_EMU = 914400;
const MAX_EMU = 51206400;

const NS_A = 'http://schemas.openxmlformats.org/drawingml/2006/main';
const NS_R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const NS_P = 'http://schemas.openxmlformats.org/presentationml/2006/main';
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const XML_HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';

const EMPTY_TREE =
  '<p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>' +
  '<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr></p:spTree>';

const rels = (items: { id: string; type: string; target: string }[]): string =>
  XML_HEAD +
  '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
  items.map((i) => `<Relationship Id="${i.id}" Type="${REL}/${i.type}" Target="${i.target}"/>`).join('') +
  '</Relationships>';

const THEME =
  XML_HEAD +
  `<a:theme xmlns:a="${NS_A}" name="Decker"><a:themeElements>` +
  '<a:clrScheme name="Decker"><a:dk1><a:srgbClr val="000000"/></a:dk1><a:lt1><a:srgbClr val="FFFFFF"/></a:lt1>' +
  '<a:dk2><a:srgbClr val="1F1F1F"/></a:dk2><a:lt2><a:srgbClr val="F5F5F5"/></a:lt2>' +
  '<a:accent1><a:srgbClr val="4285F4"/></a:accent1><a:accent2><a:srgbClr val="EA4335"/></a:accent2>' +
  '<a:accent3><a:srgbClr val="FBBC04"/></a:accent3><a:accent4><a:srgbClr val="34A853"/></a:accent4>' +
  '<a:accent5><a:srgbClr val="FF6D01"/></a:accent5><a:accent6><a:srgbClr val="46BDC6"/></a:accent6>' +
  '<a:hlink><a:srgbClr val="1155CC"/></a:hlink><a:folHlink><a:srgbClr val="674EA7"/></a:folHlink></a:clrScheme>' +
  '<a:fontScheme name="Decker"><a:majorFont><a:latin typeface="Arial"/><a:ea typeface=""/><a:cs typeface=""/></a:majorFont>' +
  '<a:minorFont><a:latin typeface="Arial"/><a:ea typeface=""/><a:cs typeface=""/></a:minorFont></a:fontScheme>' +
  '<a:fmtScheme name="Decker"><a:fillStyleLst>' +
  '<a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill>' +
  '</a:fillStyleLst><a:lnStyleLst>' +
  '<a:ln w="9525"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln w="9525"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln w="9525"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln>' +
  '</a:lnStyleLst><a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst>' +
  '<a:bgFillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:bgFillStyleLst>' +
  '</a:fmtScheme></a:themeElements></a:theme>';

/** Taille de page en EMU, bornée à ce que PowerPoint (et donc la conversion Drive) accepte. */
export function pageSizeEmu(widthPt: number, heightPt: number): { cx: number; cy: number } {
  const clamp = (pt: number) => Math.min(MAX_EMU, Math.max(MIN_EMU, Math.round(pt * EMU_PER_PT)));
  return { cx: clamp(widthPt), cy: clamp(heightPt) };
}

type Kind = 'blank' | 'template';

interface Ph {
  type: 'title' | 'ctrTitle' | 'subTitle' | 'body';
  idx?: number;
  /** x, y, largeur, hauteur en fraction de la page. */
  box: [number, number, number, number];
  text: string;
}

/** Les layouts prédéfinis de Slides, avec leurs noms d'API (`layoutProperties.name`) : le mode template s'appuie dessus. */
const TEMPLATE_LAYOUTS: { name: string; phs: Ph[] }[] = [
  {
    name: 'TITLE',
    phs: [
      { type: 'ctrTitle', box: [0.1, 0.25, 0.8, 0.28], text: 'Title' },
      { type: 'subTitle', idx: 1, box: [0.1, 0.55, 0.8, 0.15], text: 'Subtitle' },
    ],
  },
  { name: 'SECTION_HEADER', phs: [{ type: 'title', box: [0.1, 0.38, 0.8, 0.24], text: 'Section title' }] },
  {
    name: 'TITLE_AND_BODY',
    phs: [
      { type: 'title', box: [0.06, 0.05, 0.88, 0.17], text: 'Title' },
      { type: 'body', idx: 1, box: [0.06, 0.25, 0.88, 0.62], text: 'Body' },
    ],
  },
  {
    name: 'TITLE_AND_TWO_COLUMNS',
    phs: [
      { type: 'title', box: [0.06, 0.05, 0.88, 0.17], text: 'Title' },
      { type: 'body', idx: 1, box: [0.06, 0.25, 0.42, 0.62], text: 'Left column' },
      { type: 'body', idx: 2, box: [0.52, 0.25, 0.42, 0.62], text: 'Right column' },
    ],
  },
  { name: 'TITLE_ONLY', phs: [{ type: 'title', box: [0.06, 0.05, 0.88, 0.17], text: 'Title' }] },
  {
    name: 'ONE_COLUMN_TEXT',
    phs: [
      { type: 'title', box: [0.3, 0.1, 0.4, 0.17], text: 'Title' },
      { type: 'body', idx: 1, box: [0.3, 0.3, 0.4, 0.58], text: 'Body' },
    ],
  },
  { name: 'MAIN_POINT', phs: [{ type: 'title', box: [0.06, 0.2, 0.88, 0.6], text: 'Main point' }] },
  {
    name: 'SECTION_TITLE_AND_DESCRIPTION',
    phs: [
      { type: 'title', box: [0.06, 0.2, 0.4, 0.6], text: 'Section title' },
      { type: 'subTitle', idx: 1, box: [0.54, 0.2, 0.4, 0.6], text: 'Description' },
    ],
  },
  { name: 'CAPTION_ONLY', phs: [{ type: 'body', idx: 1, box: [0.06, 0.78, 0.88, 0.14], text: 'Caption' }] },
  {
    name: 'BIG_NUMBER',
    phs: [
      { type: 'title', box: [0.1, 0.2, 0.8, 0.38], text: 'Big number' },
      { type: 'body', idx: 1, box: [0.1, 0.6, 0.8, 0.2], text: 'Label' },
    ],
  },
  { name: 'BLANK', phs: [] },
];

function phXml(ph: Ph, id: number, cx: number, cy: number): string {
  const [fx, fy, fw, fh] = ph.box;
  const idxAttr = ph.idx === undefined ? '' : ` idx="${ph.idx}"`;
  return (
    `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="${ph.type} ${id}"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr><p:ph type="${ph.type}"${idxAttr}/></p:nvPr></p:nvSpPr>` +
    `<p:spPr><a:xfrm><a:off x="${Math.round(fx * cx)}" y="${Math.round(fy * cy)}"/><a:ext cx="${Math.round(fw * cx)}" cy="${Math.round(fh * cy)}"/></a:xfrm></p:spPr>` +
    `<p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr lang="en-US"/><a:t>${ph.text}</a:t></a:r></a:p></p:txBody></p:sp>`
  );
}

const treeOf = (shapes: string): string => EMPTY_TREE.replace('</p:spTree>', `${shapes}</p:spTree>`);

/** Master du template : titre, corps (sans puces) et numéro de slide, comme le Master prédéfini de Slides. */
function templateMasterXml(cx: number, cy: number, ns: string, layoutCount: number): string {
  const slideNumber =
    `<p:sp><p:nvSpPr><p:cNvPr id="9" name="Slide Number"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr><p:ph type="sldNum" sz="quarter" idx="4"/></p:nvPr></p:nvSpPr>` +
    `<p:spPr><a:xfrm><a:off x="${Math.round(0.88 * cx)}" y="${Math.round(0.93 * cy)}"/><a:ext cx="${Math.round(0.08 * cx)}" cy="${Math.round(0.05 * cy)}"/></a:xfrm></p:spPr>` +
    '<p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:fld id="{B6F15528-21DE-4FAA-801E-634DDDAF4B2B}" type="slidenum"><a:rPr lang="en-US"/><a:t>#</a:t></a:fld></a:p></p:txBody></p:sp>';
  const shapes =
    phXml({ type: 'title', box: [0.06, 0.05, 0.88, 0.17], text: 'Title' }, 2, cx, cy) +
    phXml({ type: 'body', idx: 1, box: [0.06, 0.25, 0.88, 0.62], text: 'Body' }, 3, cx, cy) +
    slideNumber;
  const layoutIds = Array.from({ length: layoutCount }, (_, i) => `<p:sldLayoutId id="${2147483649 + i}" r:id="rId${i + 1}"/>`).join('');
  const fill = '<a:solidFill><a:schemeClr val="tx1"/></a:solidFill>';
  return (
    XML_HEAD +
    `<p:sldMaster ${ns}><p:cSld><p:bg><p:bgPr><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill><a:effectLst/></p:bgPr></p:bg>${treeOf(shapes)}</p:cSld>` +
    '<p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>' +
    `<p:sldLayoutIdLst>${layoutIds}</p:sldLayoutIdLst>` +
    `<p:txStyles><p:titleStyle><a:lvl1pPr algn="l"><a:defRPr sz="3600">${fill}<a:latin typeface="+mj-lt"/></a:defRPr></a:lvl1pPr></p:titleStyle>` +
    `<p:bodyStyle><a:lvl1pPr marL="0" indent="0"><a:buNone/><a:defRPr sz="1800">${fill}<a:latin typeface="+mn-lt"/></a:defRPr></a:lvl1pPr></p:bodyStyle>` +
    `<p:otherStyle><a:lvl1pPr><a:defRPr sz="1800">${fill}<a:latin typeface="+mn-lt"/></a:defRPr></a:lvl1pPr></p:otherStyle></p:txStyles></p:sldMaster>`
  );
}

function pptxParts(widthPt: number, heightPt: number, kind: Kind): Record<string, string> {
  const { cx, cy } = pageSizeEmu(widthPt, heightPt);
  const ns = `xmlns:a="${NS_A}" xmlns:r="${NS_R}" xmlns:p="${NS_P}"`;
  const layouts = kind === 'template' ? TEMPLATE_LAYOUTS : [TEMPLATE_LAYOUTS[TEMPLATE_LAYOUTS.length - 1]];
  const layoutCount = layouts.length;
  const parts: Record<string, string> = {
    '[Content_Types].xml':
      XML_HEAD +
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Default Extension="xml" ContentType="application/xml"/>' +
      '<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>' +
      '<Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/>' +
      layouts
        .map((_, i) => `<Override PartName="/ppt/slideLayouts/slideLayout${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"/>`)
        .join('') +
      '<Override PartName="/ppt/slides/slide1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>' +
      '<Override PartName="/ppt/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>' +
      '</Types>',
    '_rels/.rels': rels([{ id: 'rId1', type: 'officeDocument', target: 'ppt/presentation.xml' }]),
    'ppt/presentation.xml':
      XML_HEAD +
      `<p:presentation ${ns}><p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst>` +
      '<p:sldIdLst><p:sldId id="256" r:id="rId2"/></p:sldIdLst>' +
      `<p:sldSz cx="${cx}" cy="${cy}"/><p:notesSz cx="6858000" cy="9144000"/></p:presentation>`,
    'ppt/_rels/presentation.xml.rels': rels([
      { id: 'rId1', type: 'slideMaster', target: 'slideMasters/slideMaster1.xml' },
      { id: 'rId2', type: 'slide', target: 'slides/slide1.xml' },
      { id: 'rId3', type: 'theme', target: 'theme/theme1.xml' },
    ]),
    'ppt/slideMasters/slideMaster1.xml':
      kind === 'template'
        ? templateMasterXml(cx, cy, ns, layoutCount)
        : XML_HEAD +
          `<p:sldMaster ${ns}><p:cSld><p:bg><p:bgPr><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill><a:effectLst/></p:bgPr></p:bg>${EMPTY_TREE}</p:cSld>` +
          '<p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>' +
          '<p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst></p:sldMaster>',
    'ppt/slideMasters/_rels/slideMaster1.xml.rels': rels([
      ...layouts.map((_, i) => ({ id: `rId${i + 1}`, type: 'slideLayout', target: `../slideLayouts/slideLayout${i + 1}.xml` })),
      { id: `rId${layoutCount + 1}`, type: 'theme', target: '../theme/theme1.xml' },
    ]),
    // La slide par défaut reprend le premier layout (« Titre » en template, « Vide » en deck), comme à la création native.
    'ppt/slides/slide1.xml':
      XML_HEAD + `<p:sld ${ns}><p:cSld>${EMPTY_TREE}</p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>`,
    'ppt/slides/_rels/slide1.xml.rels': rels([{ id: 'rId1', type: 'slideLayout', target: '../slideLayouts/slideLayout1.xml' }]),
    'ppt/theme/theme1.xml': THEME,
  };
  layouts.forEach((layout, i) => {
    const shapes = layout.phs.map((ph, j) => phXml(ph, j + 2, cx, cy)).join('');
    const typeAttr = layout.name === 'BLANK' ? ' type="blank"' : '';
    parts[`ppt/slideLayouts/slideLayout${i + 1}.xml`] =
      XML_HEAD + `<p:sldLayout ${ns}${typeAttr} preserve="1"><p:cSld name="${layout.name}">${treeOf(shapes)}</p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sldLayout>`;
    parts[`ppt/slideLayouts/_rels/slideLayout${i + 1}.xml.rels`] = rels([{ id: 'rId1', type: 'slideMaster', target: '../slideMasters/slideMaster1.xml' }]);
  });
  return parts;
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(data: Buffer): number {
  let c = 0xffffffff;
  for (const byte of data) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** Zip sans compression (méthode « stored ») : suffisant pour quelques Ko de XML. */
function zipStored(files: Record<string, string>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const nameBuf = Buffer.from(name, 'utf8');
    const data = Buffer.from(text, 'utf8');
    const crc = crc32(data);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version nécessaire
    local.writeUInt16LE(0x0800, 6); // noms de fichier en UTF-8
    local.writeUInt16LE(0, 8); // stored
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    locals.push(local, nameBuf, data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);

    offset += local.length + nameBuf.length + data.length;
  }
  const centralSize = centrals.reduce((n, b) => n + b.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...centrals, end]);
}

/** .pptx d'une slide vierge (layout « BLANK ») à la taille de page demandée, en points. */
export function buildBlankPptx(widthPt: number, heightPt: number): Buffer {
  return zipStored(pptxParts(widthPt, heightPt, 'blank'));
}

/** .pptx d'un thème avec les layouts prédéfinis de Slides, à la taille de page demandée, en points. */
export function buildTemplatePptx(widthPt: number, heightPt: number): Buffer {
  return zipStored(pptxParts(widthPt, heightPt, 'template'));
}
