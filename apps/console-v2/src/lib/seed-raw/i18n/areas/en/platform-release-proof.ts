// Platform release proof & data-source copy in English and Arabic (issue #302).

const messages = {
  platformReleaseProof: {
    page: {
      eyebrow: 'Platform',
      titleAccent: 'Release',
      titlePlain: 'proof',
      readOnly: 'read-only',
      deniedHint: 'Release proof governance requires settings permission.',
      loadingTitle: 'Loading release proof governance',
      errorTitle: 'Release proof governance failed',
      rpcFailed: '{rpc} failed',
      emptyText: 'No release proof governance rows returned.',
    },
    kpi: {
      total: 'Proof rows',
      configured: 'Configured',
      gaps: 'Evidence gaps',
      consoleGaps: 'Console gaps',
      docsLinked: 'Docs linked',
    },
    columns: {
      surfaceLabel: 'Surface',
      surfaceId: 'Key',
      stage: 'Stage',
      deployEnvironment: 'Env',
      evidenceStatus: 'Evidence',
      stageWorkflowFile: 'Stage workflow',
      artifactName: 'Artifact',
      jsonEntrySuffix: 'Manifest',
      proofGuard: 'Guard',
      sourcePaths: 'Config evidence',
      docPaths: 'Docs',
    },
    status: {
      configured: 'configured',
      passed: 'passed',
      active: 'active',
      missing_evidence_contract: 'missing_evidence_contract',
      missing: 'missing',
      blocked: 'blocked',
      partial: 'partial',
      warning: 'warning',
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
