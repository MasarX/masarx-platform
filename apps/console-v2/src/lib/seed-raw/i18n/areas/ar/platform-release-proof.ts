// Platform release proof & data-source copy in English and Arabic (issue #302).
import type { CatalogShape } from '@/lib/i18n-catalog';
import type English from '../en/platform-release-proof';

const messages: CatalogShape<typeof English> = {
  platformReleaseProof: {
    page: {
      eyebrow: 'المنصة',
      titleAccent: 'إثبات',
      titlePlain: 'الإصدار',
      readOnly: 'للقراءة فقط',
      deniedHint: 'تحتاج إلى صلاحية الإعدادات لعرض إثبات الإصدار.',
      loadingTitle: 'جارٍ تحميل إثبات الإصدار',
      errorTitle: 'تعذّر تحميل إثبات الإصدار',
      rpcFailed: 'فشل استدعاء {rpc}',
      emptyText: 'لا توجد أجزاء إصدار لعرضها.',
    },
    kpi: {
      total: 'الأجزاء',
      configured: 'مُهيّأة',
      gaps: 'فجوات الأدلة',
      consoleGaps: 'فجوات لوحة التحكم',
      docsLinked: 'لها مستندات',
    },
    columns: {
      surfaceLabel: 'الجزء',
      surfaceId: 'المفتاح',
      stage: 'بيئة الإصدار',
      deployEnvironment: 'البيئة',
      evidenceStatus: 'الإثبات',
      stageWorkflowFile: 'سير العمل',
      artifactName: 'الملف المُخرَج',
      jsonEntrySuffix: 'البيان',
      proofGuard: 'الضابط',
      sourcePaths: 'القواعد',
      docPaths: 'المستندات',
    },
    status: {
      configured: 'مُهيّأ',
      passed: 'ناجح',
      active: 'نشط',
      missing_evidence_contract: 'لا توجد قاعدة إثبات',
      missing: 'مفقود',
      blocked: 'محظور',
      partial: 'جزئي',
      warning: 'تحذير',
    },
    stages: {
      any: 'كل البيئات',
      ci: 'الاختبارات الآلية',
      dev: 'التطوير',
      stg: 'ما قبل الإنتاج',
      prod: 'الإنتاج',
    },
    tabs: {
      label: 'أجزاء الإصدار',
      gaps: 'الفجوات',
      noGaps: 'لا توجد فجوات. إثبات كل جزء مُعدّ.',
    },
    panel: {
      files: 'الملفات',
      evidenceWorkflow: 'سير عمل الإثبات',
      source: 'مصدر هذه البيانات',
    },
    dataSource: {
      noOverrides: 'بلا تجاوزات',
      operationTrigger: 'نقطة دخول واردة للعملية {op}',
      operationTransform: 'تعيين وتحويل · {op}',
      operationGuard: 'ضابط تحقق · {op}',
      operationManual: 'مراجعة يدوية · {op}',
      operationAction: 'إجراء · {op}',
    },
  },
};

export default messages;
