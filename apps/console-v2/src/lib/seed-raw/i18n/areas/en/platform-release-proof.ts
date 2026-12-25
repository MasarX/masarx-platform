// Platform release proof & data-source copy in English and Arabic (issue #302).

const messages = {
  platformReleaseProof: {
    page: {
      eyebrow: 'Platform',
      titleAccent: 'Release',
      titlePlain: 'proof',
      readOnly: 'read-only',
      deniedHint: 'You need settings permission to see release proof.',
      loadingTitle: 'Loading release proof',
      errorTitle: 'Release proof did not load',
      rpcFailed: '{rpc} failed',
      emptyText: 'No release parts to show.',
    },
    kpi: {
      total: 'Parts',
      configured: 'Configured',
      gaps: 'Evidence gaps',
      consoleGaps: 'Console gaps',
      docsLinked: 'With documents',
    },
    columns: {
      surfaceLabel: 'Part',
      surfaceId: 'Key',
      stage: 'Released to',
      deployEnvironment: 'Environment',
      evidenceStatus: 'Proof',
      stageWorkflowFile: 'Workflow',
      artifactName: 'Artifact',
      jsonEntrySuffix: 'Manifest',
      proofGuard: 'Guard',
      sourcePaths: 'Rules',
      docPaths: 'Documents',
    },
    status: {
      configured: 'Configured',
      passed: 'Passed',
      active: 'Active',
      missing_evidence_contract: 'No proof rule',
      missing: 'Missing',
      blocked: 'Blocked',
      partial: 'Partial',
      warning: 'Warning',
    },
    stages: {
      any: 'Every environment',
      ci: 'Automated tests',
      dev: 'Development',
      stg: 'Staging',
      prod: 'Production',
    },
    tabs: {
      label: 'Release parts',
      gaps: 'Gaps',
      noGaps: 'No gaps. Every part has its proof set up.',
    },
    panel: {
      files: 'Files',
      evidenceWorkflow: 'Proof workflow',
      source: 'Where this comes from',
    },
    dataSource: {
      noOverrides: 'no overrides',
      operationTrigger: 'Inbound entrypoint for {op}',
      operationTransform: 'Mapping/transform · {op}',
      operationGuard: 'Guard · {op}',
      operationManual: 'Manual review · {op}',
      operationAction: 'Action · {op}',
    },
  },
};

export default messages;
