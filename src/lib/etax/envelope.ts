/**
 * XTX の外側 (DATA / 手続き / CATALOG / CONTENTS) を組み立てる。
 *
 * 構造 (「データ形式等仕様書」図 2-1 と、手続きの XSD):
 *
 *   <?xml version="1.0" encoding="UTF-8"?>
 *   <DATA xmlns="(手続きの名前空間)" id="DATA">
 *     <{手続き} VR="..." id="{手続き}">
 *       <CATALOG id="CATALOG"> … 管理用部分 (RDF) … </CATALOG>
 *       <CONTENTS id="CONTENTS">
 *         <IT VR="1.5" id="IT"> … 納税者の情報 … </IT>
 *         … 帳票 …
 *       </CONTENTS>
 *     </{手続き}>
 *     <!-- 電子署名 (dsig:Signature) は、e-Tax の側で付ける。ここでは付けない -->
 *   </DATA>
 *
 * 名前空間 (XSD で確かめたこと):
 *   - 手続きの XSD (RKO0010-250.xsd など) は、ルート要素 DATA を「手続きの名前空間」
 *     (…/XSD/shotoku・…/XSD/shohi) に定義している。だから DATA に xmlns を付ける。付けないと、
 *     XSD の検証は最初の 1 行 (「DATA という要素は定義されていない」) で止まる。
 *   - IT 部 (general/ITdefinition.xsd) と CATALOG (general/CATALOG.xsd) は、名前空間を持たない XSD を
 *     手続きの XSD が取り込む形なので、IT・CATALOG とその子も手続きの名前空間になる。
 *     general の名前空間になるのは、共通ボキャブラリの複合型の「子」だけ (gen:era・gen:zip1 など。parts.ts)。
 *   - この並びで、XTX まるごとを xmllint --schema に通せる (xsd-conformance.test.ts)。
 *
 * 確かめられていないこと:
 *   - XSD に通ることは必要条件で、e-Tax が受け付けることの証明ではない。e-Tax での読み込みは、
 *     利用者が実際に試して確かめる。以前この場所にあった「DATA に xmlns を付けると検証に通らない」
 *     「付けない形で e-Tax の表示まで通った」という説明は、XSD と合わないので消した
 *     (その時に試したファイルは残っておらず、確かめ直せない)。
 *   - CATALOG の中身は XSD では検査されない (rdf の要素なら何でも通る)。下の buildCatalog を参照。
 */

import type { EtaxContext } from "./types";
import { NAMESPACES } from "./codes";
import { type XmlNode, renderDocument, elc } from "./xml-builder";

/**
 * CATALOG (管理用部分) を作る。
 *
 * 骨組みは「データ形式等仕様書」図 2-2 のとおり:
 *   SEND_DATA (必須・1 回) / IT_SEC (1 回) / FORM_SEC (帳票ごとに rdf:li) /
 *   TENPU_SEC・XBRL_SEC・XBRL2_1_SEC・SOFUSHO_SEC・ATTACH_SEC・CSV_SEC (使わない時は空の要素で書く)。
 *
 * IT_SEC と rdf:li の中身 (「構造を記述した RDF」) は、手元の仕様書に書き方が載っていない。
 * ここでは、IT 部と各帳票の id を rdf:description の about で指す形にしている。XSD では検査されない部分なので、
 * e-Tax がこの形を受け付けるかは、実際に読み込ませて確かめるしかない。
 *
 * @param formIds CONTENTS に入れた帳票の id (例: ["KOA020-1", "KOA210-1"])
 */
export function buildCatalog(formIds: string[]): XmlNode {
  const pointer = (id: string): XmlNode => elc("rdf:description", [], { about: `#${id}` });
  return elc(
    "CATALOG",
    [
      elc(
        "rdf:RDF",
        [
          elc(
            "rdf:description",
            [
              elc("SEND_DATA", []),
              elc("IT_SEC", [pointer("IT")]),
              elc("FORM_SEC", [elc("rdf:Seq", formIds.map((id) => elc("rdf:li", [pointer(id)])))]),
              elc("TENPU_SEC", []),
              elc("XBRL_SEC", []),
              elc("XBRL2_1_SEC", []),
              elc("SOFUSHO_SEC", []),
              elc("ATTACH_SEC", []),
              elc("CSV_SEC", []),
            ],
            { ID: "REPORT" }
          ),
        ],
        { "xmlns:rdf": NAMESPACES.rdf }
      ),
    ],
    { id: "CATALOG" }
  );
}

/**
 * 手続きの要素 (DATA 直下の <RKO0010> / <RSH0010> …) を作る。
 *
 * @param procedureCode  例: "RKO0010"
 * @param version        例: "25.0.0"
 * @param catalogNode    buildCatalog() の戻り値
 * @param contentsNode   IT 部 + 帳票をまとめた CONTENTS
 * @param namespace      手続きの名前空間 (shotoku / shohi)
 */
export function buildProcedureRoot(
  procedureCode: string,
  version: string,
  catalogNode: XmlNode,
  contentsNode: XmlNode,
  namespace: string
): XmlNode {
  return elc(procedureCode, [catalogNode, contentsNode], {
    // DATA と同じ名前空間。手続きの要素だけを取り出して扱う道具でも名前空間が分かるように、ここにも書く
    xmlns: namespace,
    "xmlns:gen": NAMESPACES.general,
    "xmlns:kyo": NAMESPACES.kyotsu,
    "xmlns:dsig": NAMESPACES.dsig,
    "xmlns:xsi": "http://www.w3.org/2001/XMLSchema-instance",
    VR: version,
    id: procedureCode,
  });
}

/**
 * DATA で包んで、XTX 全体を文字列にする。
 *
 * DATA は手続きの名前空間の要素 (XSD のルート要素) なので、xmlns を付ける。
 */
export function buildXtx(procedureRoot: XmlNode, namespace?: string): string {
  const ns = namespace ?? (procedureRoot.attrs?.xmlns as string | undefined);
  const root = elc("DATA", [procedureRoot], { xmlns: ns, id: "DATA" });
  return renderDocument(root);
}

/**
 * 1 つの手続きの XTX を組み立てる (帳票は呼び出し側で作る)。
 */
export function wrapInEnvelope(opts: {
  procedureCode: string;
  version: string;
  namespace: string;
  ctx: EtaxContext;
  itSection: XmlNode;
  formParts: XmlNode[];
}): string {
  const formIds = opts.formParts
    .map((p) => p.attrs?.id)
    .filter((id): id is string => typeof id === "string" && id.length > 0);
  const catalog = buildCatalog(formIds);
  const contents = elc("CONTENTS", [opts.itSection, ...opts.formParts], { id: "CONTENTS" });
  const procRoot = buildProcedureRoot(opts.procedureCode, opts.version, catalog, contents, opts.namespace);
  return buildXtx(procRoot, opts.namespace);
}
