"use client";

import dynamic from "next/dynamic";
import { useLabelDesignerTranslator } from "./i18n";

export type PdfPreviewProps = {
  pdfBase64: string;
  testIdPrefix?: string;
};

function PdfPreviewLoading() {
  const t = useLabelDesignerTranslator("ui.labelDesigner.preview");
  return (
    <div className="flex items-center justify-center p-8 text-sm text-ui-muted">
      {t("pdfLoading")}
    </div>
  );
}

export const PdfPreview = dynamic<PdfPreviewProps>(
  () => import("./pdf-preview-document").then((mod) => mod.PdfPreview),
  {
    ssr: false,
    loading: () => <PdfPreviewLoading />,
  },
);
