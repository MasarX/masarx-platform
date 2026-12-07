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
      deniedHint: 'تتطلب حوكمة إثبات الإصدار صلاحية الإعدادات.',
      loadingTitle: 'جارٍ تحميل حوكمة إثبات الإصدار',
      errorTitle: 'فشل تحميل حوكمة إثبات الإصدار',
      rpcFailed: 'فشل استدعاء {rpc}',
      emptyText: 'لم تُرجع أي صفوف لحوكمة إثبات الإصدار.',
    },
    kpi: {
      total: 'صفوف الإثبات',
      configured: 'مُهيّأة',
      gaps: 'فجوات الأدلة',
      consoleGaps: 'فجوات لوحة التحكم',
      docsLinked: 'مستندات مرتبطة',
    },
    columns: {
      surfaceLabel: 'السطح',
      surfaceId: 'المفتاح',
      stage: 'المرحلة',
      deployEnvironment: 'البيئة',
      evidenceStatus: 'الدليل',
      stageWorkflowFile: 'سير عمل المرحلة',
      artifactName: 'الملف المُخرَج',
      jsonEntrySuffix: 'البيان',
      proofGuard: 'الضابط',
      sourcePaths: 'أدلة الإعداد',
      docPaths: 'المستندات',
    },
    status: {
      configured: 'مُهيّأ',
      passed: 'ناجح',
      active: 'نشط',
      missing_evidence_contract: 'عقد دليل مفقود',
      missing: 'مفقود',
      blocked: 'محظور',
      partial: 'جزئي',
      warning: 'تحذير',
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
