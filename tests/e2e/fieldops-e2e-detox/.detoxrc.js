const path = require('path');

const FIELDOPS_ROOT = path.resolve(__dirname, '..', '..', '..', 'apps', 'fieldops');
const ciApkDir = process.env.FIELDOPS_DETOX_APK_DIR;
const IOS_APP_PATH = path.join(
  FIELDOPS_ROOT,
  'ios',
  'build',
  'Build',
  'Products',
  'Debug-iphonesimulator',
  'FieldOps.app'
);
const ANDROID_APP_PATH = path.join(
  FIELDOPS_ROOT,
  'android',
  'app',
  'build',
  'outputs',
  'apk',
  'debug',
  'app-debug.apk'
);

/** @type {import('detox/config').DetoxConfig} */
module.exports = {
  testRunner: {
    args: {
      config: path.join(__dirname, 'jest.detox.config.js'),
    },
    jest: {
      setupTimeout: 180_000,
    },
  },
  apps: {
    'ios.debug': {
      type: 'ios.app',
      binaryPath: IOS_APP_PATH,
      build: `cd ${FIELDOPS_ROOT} && xcodebuild -workspace ios/FieldOps.xcworkspace -scheme FieldOps -configuration Debug -sdk iphonesimulator -derivedDataPath ios/build`,
    },
    'android.debug': {
      type: 'android.apk',
      binaryPath: ANDROID_APP_PATH,
      build: `cd ${FIELDOPS_ROOT} && ./android/gradlew -p android assembleDebug assembleAndroidTest -DtestBuildType=debug`,
    },
  },
  devices: {
    'ios.simulator': {
      type: 'ios.simulator',
      device: {
        type: 'iPhone 15',
      },
    },
    'android.emulator': {
      type: 'android.emulator',
      device: {
        avdName: 'Pixel_7_API_35',
      },
    },
  },
  configurations: {
    'ios.sim.debug': {
      device: 'ios.simulator',
      app: 'ios.debug',
    },
    'android.emu.debug': {
      device: 'android.emulator',
      app: 'android.debug',
    },
    ...(ciApkDir && {
      'android.ci': {
        device: { type: 'android.attached', device: { adbName: '^emulator-[0-9]+$' } },
        app: {
          type: 'android.apk',
          binaryPath: path.join(ciApkDir, 'fieldops.apk'),
          testBinaryPath: path.join(ciApkDir, 'fieldops-androidTest.apk'),
        },
        artifacts: {
          plugins: { log: 'failing', screenshot: 'failing', video: 'none', timeline: 'none' },
        },
      },
    }),
  },
  logger: {
    level: 'info',
  },
  artifacts: {
    rootDir: path.join(__dirname, '.artifacts'),
    plugins: {
      log: 'failing',
      screenshot: 'failing',
      video: 'failing',
      timeline: 'failing',
    },
  },
  behavior: {
    init: {
      reinstallApp: true,
      exposeGlobals: false,
    },
    cleanup: {
      shutdownDevice: false,
    },
  },
};
