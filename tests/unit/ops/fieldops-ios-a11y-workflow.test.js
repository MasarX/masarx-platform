const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const yaml = require('yaml');
const { workflowEvents } = require('../../../scripts/ci-hosted/hosted-workflow-budget.cjs');

const root = path.resolve(__dirname, '../../..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');

const workflowPath = '.github/workflows/scheduled-security-health.yml';
const workflowSource = read(workflowPath);
const workflow = yaml.parse(workflowSource);
const config = JSON.parse(read('config/ci/fieldops-ios.json'));
const ciScript = read('scripts/ops/mobile/fieldops-ios-a11y-ci.sh');
const rubyScript = read('scripts/ops/mobile/configure-fieldops-ios-xcuitest.rb');
const swiftTest = read('tests/e2e/fieldops-ios-a11y/FieldOpsAlertA11yUITests.swift');
const objcObserver = read('tests/e2e/fieldops-ios-a11y/FieldOpsIosA11yObserver.m');
const harnessSource = read('apps/fieldops/src/mobile-ios-a11y-harness.tsx');
const entrySource = read('apps/fieldops/index.ts');
const appConfigSource = read('apps/fieldops/app.config.ts');

describe('FieldOps iOS Simulator accessibility audit workflow (#1277)', () => {
  test('enforces least-privilege permissions, SHA-pinned actions, script-disabled installs and zero expression injection', () => {
    expect(workflow.permissions).toEqual({ contents: 'read' });
    expect(workflow.env.NPM_CONFIG_IGNORE_SCRIPTS).toBe('true');
    expect(workflow.jobs['ios-a11y-audit'].env.SEGMENT_DOWNLOAD_TIMEOUT_MINS).toBe('1');
    expect(workflow.concurrency).toEqual({
      group: 'scheduled-${{ inputs.operation || github.event.schedule }}-${{ github.ref }}',
      'cancel-in-progress': false,
    });

    const job = workflow.jobs['ios-a11y-audit'];
    expect(job['runs-on']).toBe('macos-26');
    expect(job.permissions).toEqual({ contents: 'read' });
    expect(job['timeout-minutes']).toBeGreaterThanOrEqual(20);
    expect(job['timeout-minutes']).toBeLessThanOrEqual(60);

    for (const step of job.steps) {
      if (step.uses) {
        expect(step.uses).toMatch(/^(?:actions|github)\/[^\s@]+@[0-9a-f]{40}$/i);
      }
      if (typeof step.run === 'string') {
        expect(step.run).not.toContain('${{');
      }
    }

    const checkout = job.steps.find(step => step.uses?.startsWith('actions/checkout@'));
    expect(checkout?.with).toEqual({
      ref: '${{ github.sha }}',
      'persist-credentials': false,
    });

    const setupNode = job.steps.find(step => step.uses?.startsWith('actions/setup-node@'));
    expect(setupNode?.with).toEqual({
      'node-version-file': '.nvmrc',
      'package-manager-cache': false,
    });
  });

  test('runs only in its manual lane so PR concurrency and main push reserve stay untouched', () => {
    const events = workflowEvents(workflow.on).sort();
    expect(events).toEqual(['schedule', 'workflow_dispatch']);
    expect(workflow.on.pull_request).toBeUndefined();
    expect(workflow.on.merge_group).toBeUndefined();
    expect(workflow.on.push).toBeUndefined();
    expect(workflow.jobs['ios-a11y-audit'].if).toBe("needs.admit.outputs.lane == 'fieldops-ios-a11y'");
    expect(workflow.on.workflow_dispatch.inputs.operation.options).toContain('fieldops-ios-a11y');
  });

  test('uploads bounded diagnostics on always() with artifact governance flags', () => {
    const upload = workflow.jobs['ios-a11y-audit'].steps.find(step =>
      step.uses?.startsWith('actions/upload-artifact@'),
    );
    expect(upload).toBeDefined();
    expect(upload.if).toBe('${{ always() }}');
    expect(upload['continue-on-error']).toBe(true);
    expect(upload.with['include-hidden-files']).toBe(false);
    expect(upload.with['retention-days']).toBeGreaterThanOrEqual(1);
    expect(upload.with['retention-days']).toBeLessThanOrEqual(7);
    const paths = upload.with.path.trim().split('\n').map(line => line.trim());
    expect(paths).toEqual([
      'ci-reports/fieldops-ios-a11y/summary.txt',
      'ci-reports/fieldops-ios-a11y/xcodebuild.log',
      'ci-reports/fieldops-ios-a11y/native-announcements.log',
    ]);
  });

  test('builds ad-hoc signed iOS Simulator artifacts, revokes camera after install, and verifies native RCTAccessibilityManager announcements', () => {
    expect(ciScript).toContain('npm ci --ignore-scripts --no-audit --no-fund');
    expect(ciScript).toContain('resolve_xcodeproj_ruby');
    expect(ciScript).toContain('CODE_SIGNING_ALLOWED=YES');
    expect(ciScript).toContain('CODE_SIGNING_REQUIRED=NO');
    expect(ciScript).toContain('CODE_SIGN_IDENTITY="-"');
    expect(ciScript).toContain('DEVELOPMENT_TEAM=""');
    expect(ciScript).toContain('xcodebuild build-for-testing');
    expect(ciScript).toContain('xcrun simctl install "$SIM_UDID" "$APP_BUNDLE"');
    expect(ciScript).toContain('xcrun simctl privacy "$SIM_UDID" revoke camera "$BUNDLE_ID"');
    expect(ciScript).not.toMatch(/simctl privacy.*\|\|\s*true/);
    expect(ciScript).toContain('xcodebuild test-without-building');
    expect(ciScript).toContain('configure-fieldops-ios-xcuitest.rb');
    expect(ciScript).toContain('pod install');

    const xcodeVersionIdx = ciScript.indexOf('xcodebuild -version');
    const swiftVersionIdx = ciScript.indexOf('xcrun swiftc --version');
    const buildForTestingIdx = ciScript.indexOf('xcodebuild build-for-testing');
    expect(xcodeVersionIdx).toBeGreaterThan(-1);
    expect(swiftVersionIdx).toBeGreaterThan(-1);
    expect(buildForTestingIdx).toBeGreaterThan(xcodeVersionIdx);
    expect(buildForTestingIdx).toBeGreaterThan(swiftVersionIdx);
    expect(ciScript.match(/^xcode_version=\$\{XCODE_VERSION\}$/gm)).toHaveLength(2);
    expect(ciScript.match(/^swift_version=\$\{SWIFT_VERSION\}$/gm)).toHaveLength(2);

    const installIdx = ciScript.indexOf('xcrun simctl install "$SIM_UDID" "$APP_BUNDLE"');
    const revokeIdx = ciScript.indexOf('xcrun simctl privacy "$SIM_UDID" revoke camera "$BUNDLE_ID"');
    const testIdx = ciScript.indexOf('xcodebuild test-without-building');
    expect(installIdx).toBeGreaterThan(-1);
    expect(revokeIdx).toBeGreaterThan(installIdx);
    expect(testIdx).toBeGreaterThan(revokeIdx);

    expect(rubyScript).toContain("config.build_settings['PRODUCT_NAME'] = '$(TARGET_NAME)'");
    expect(rubyScript).toContain("config.build_settings['PRODUCT_MODULE_NAME'] = test_target_name");
    expect(rubyScript).toContain("config.build_settings['WRAPPER_EXTENSION'] = 'xctest'");
    expect(rubyScript).toContain("config.build_settings['USES_XCTRUNNER'] = 'YES'");
    expect(rubyScript).toContain("config.build_settings['BUNDLE_LOADER'] = ''");
    expect(rubyScript).toContain("config.build_settings['GENERATE_INFOPLIST_FILE'] = 'YES'");
    expect(rubyScript).toContain("config.build_settings['MARKETING_VERSION'] = '1.0'");
    expect(rubyScript).toContain("config.build_settings['CURRENT_PROJECT_VERSION'] = '1'");
    expect(rubyScript).toContain("config.build_settings['LD_RUNPATH_SEARCH_PATHS']");
    expect(rubyScript).toContain("'@executable_path/Frameworks'");
    expect(rubyScript).toContain("'@loader_path/Frameworks'");
    expect(rubyScript).toContain("project.root_object.attributes['TargetAttributes'][test_target.uuid]");
    expect(rubyScript).toContain("'TestTargetID' => app_target.uuid");
    expect(rubyScript).toContain("config.build_settings['CODE_SIGNING_ALLOWED'] = 'YES'");
    expect(rubyScript).toContain("config.build_settings['CODE_SIGNING_REQUIRED'] = 'NO'");
    expect(rubyScript).toContain("config.build_settings['CODE_SIGN_IDENTITY'] = '-'");
    expect(rubyScript).toContain("config.build_settings['DEVELOPMENT_TEAM'] = ''");
    expect(rubyScript).toContain("config.build_settings['IPHONEOS_DEPLOYMENT_TARGET'] = options[:min_ios]");
    expect(rubyScript).toContain("config.build_settings['TEST_TARGET_NAME'] = app_name");
    expect(rubyScript).toContain("observer_dest = File.join(ios_dir, File.basename(objc_source))");
    expect(rubyScript).toContain("observer_ref = project.main_group.files.find { |f| f.path == File.basename(objc_source) }");
    expect(rubyScript).toContain("project.main_group.new_file(File.basename(objc_source))");
    expect(rubyScript).not.toContain("File.join(app_source_dir, File.basename(objc_source))");
    expect(rubyScript).not.toContain('app_group.new_file');
    expect(rubyScript).toContain(':ui_test_bundle');

    expect(ciScript).toContain('${candidate_rubies[@]+"${candidate_rubies[@]}"}');
    expect(ciScript).toContain('${candidate_gem_paths[@]+"${candidate_gem_paths[@]}"}');
    expect(ciScript).not.toContain('${#candidate_rubies[@]}');
    expect(ciScript).not.toContain('${#candidate_gem_paths[@]}');
    expect(ciScript).toContain('ONLY_ACTIVE_ARCH=YES');
    expect(ciScript).toContain('APP_BUNDLE="$PRODUCTS_DIR/${SCHEME}.app"');
    expect(ciScript).toContain("! -name '*-Runner.app'");
    expect(ciScript).toContain('XCTEST_BUNDLE="$PRODUCTS_DIR/${TEST_TARGET}-Runner.app/PlugIns/${TEST_TARGET}.xctest"');
    expect(ciScript).toContain('-xctestrun "$XCTESTRUN_FILE"');

    expect(objcObserver).toContain('objc_getClass("RCTAccessibilityManager")');
    expect(objcObserver).toContain('sel_registerName("announceForAccessibility:")');
    expect(objcObserver).toContain('queue:nil');
    expect(objcObserver).toContain(config.native_announcement_marker);
  });

  test('XCUITest suite invokes performAccessibilityAudit() collecting all issues and covers every #1277 alert scenario', () => {
    expect(swiftTest).toContain('@available(iOS 17.0, *)');
    expect(swiftTest).toContain('try app.performAccessibilityAudit');
    expect(swiftTest).toMatch(/performAccessibilityAudit[\s\S]*return true/);
    expect(swiftTest).toContain('com.apple.springboard');
    expect(config.covered_alert_scenarios).toHaveLength(10);
    for (const scenario of config.covered_alert_scenarios) {
      expect(swiftTest).toContain(`"${scenario}"`);
      expect(harnessSource).toContain(`"${scenario}"`);
    }
    expect(harnessSource).toContain('projectMobileV2CodLedgerTotals');
    expect(swiftTest).toContain('fieldops-ios-a11y-composer-error');
    expect(swiftTest).toContain('fieldops-ios-a11y-route-load-error');
    expect(swiftTest).toContain('mobile-v2-cod-ledger-mixed-currency-notice');
    expect(swiftTest).toContain('mobile-v2-more-device-registration-refusal');
    expect(swiftTest).toContain('mobile-v2-stop-scan-reasons-error');
    expect(swiftTest).toContain('mobile-v2-stop-scan-status');
    expect(swiftTest).toContain('Allow the camera first, then try again.');
  });

  test('keeps the iOS accessibility harness strictly CI-only and unreachable in EAS or profile builds', () => {
    expect(appConfigSource).toContain(config.harness_env_flag);
    expect(appConfigSource).toContain('cannot be used with EAS_BUILD or FIELDOPS_BUILD_PROFILE');
    expect(entrySource).toContain('isFieldOpsIosA11yHarnessEnabled');
    expect(harnessSource).toContain('Platform.OS !== "ios"');
    expect(harnessSource).toContain('process.env.EAS_BUILD === "true"');
    expect(harnessSource).toContain('process.env.FIELDOPS_BUILD_PROFILE');
    expect(harnessSource).toContain(`process.env.${config.harness_env_flag} === "1"`);
  });

  test('CI shell and Ruby helpers pass syntax checks', () => {
    const bash = process.platform === 'win32'
      ? path.join(process.env.ProgramFiles, 'Git', 'bin', 'bash.exe')
      : 'bash';
    const bashCheck = spawnSync(bash, ['-n', path.join(root, 'scripts/ops/mobile/fieldops-ios-a11y-ci.sh')], {
      encoding: 'utf8',
      timeout: 5000,
    });
    expect({ error: bashCheck.error, status: bashCheck.status, stderr: bashCheck.stderr }).toEqual({
      error: undefined,
      status: 0,
      stderr: '',
    });

    const rubyVersion = spawnSync('ruby', ['--version'], { timeout: 5000 });
    if (!rubyVersion.error && rubyVersion.status === 0) {
      const rubyCheck = spawnSync('ruby', ['-c', path.join(root, 'scripts/ops/mobile/configure-fieldops-ios-xcuitest.rb')], {
        encoding: 'utf8',
        timeout: 5000,
      });
      expect({ error: rubyCheck.error, status: rubyCheck.status, stderr: rubyCheck.stderr }).toEqual({
        error: undefined,
        status: 0,
        stderr: '',
      });
    }
  });
});
