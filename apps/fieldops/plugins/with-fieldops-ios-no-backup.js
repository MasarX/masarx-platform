const { createRunOncePlugin, withAppDelegate } = require("@expo/config-plugins");

const PLUGIN_NAME = "with-fieldops-ios-no-backup";
const IOS_NO_BACKUP_BLOCK_BEGIN = "// @fieldops-ios-no-backup-begin";
const IOS_NO_BACKUP_BLOCK_END = "// @fieldops-ios-no-backup-end";
const SWIFT_LAUNCH_ANCHOR = /([ \t]*)(return\s+)?super\.application\(\w+,\s*didFinishLaunchingWithOptions:\s*\w+\)/;

const IOS_NO_BACKUP_SWIFT_LINES = [
  IOS_NO_BACKUP_BLOCK_BEGIN,
  "do {",
  "  let fileManager = FileManager.default",
  "  var noBackup = URLResourceValues()",
  "  noBackup.isExcludedFromBackup = true",
  "  let excludeUrl: (URL) -> Void = { target in",
  "    var url = target",
  "    do {",
  "      try url.setResourceValues(noBackup)",
  "    } catch {",
  "      NSLog(\"[fieldops-ios-no-backup] Failed to set isExcludedFromBackup flag\")",
  "    }",
  "  }",
  "  let dbFiles = [\"fieldops.db\", \"fieldops.db-wal\", \"fieldops.db-shm\"]",
  "  if let documentsDir = fileManager.urls(for: .documentDirectory, in: .userDomainMask).first {",
  "    for subdir in [\"SQLite\", \"SQLite_masarx\", \"Camera\"] {",
  "      let dirUrl = documentsDir.appendingPathComponent(subdir, isDirectory: true)",
  "      try? fileManager.createDirectory(at: dirUrl, withIntermediateDirectories: true)",
  "      excludeUrl(dirUrl)",
  "      for dbFile in dbFiles {",
  "        let fileUrl = dirUrl.appendingPathComponent(dbFile, isDirectory: false)",
  "        if fileManager.fileExists(atPath: fileUrl.path) {",
  "          excludeUrl(fileUrl)",
  "        }",
  "      }",
  "      if let entries = try? fileManager.contentsOfDirectory(at: dirUrl, includingPropertiesForKeys: nil) {",
  "        for entry in entries {",
  "          excludeUrl(entry)",
  "        }",
  "      }",
  "    }",
  "    for dbFile in dbFiles {",
  "      let fileUrl = documentsDir.appendingPathComponent(dbFile, isDirectory: false)",
  "      if fileManager.fileExists(atPath: fileUrl.path) {",
  "        excludeUrl(fileUrl)",
  "      }",
  "    }",
  "  }",
  "  if let cachesDir = fileManager.urls(for: .cachesDirectory, in: .userDomainMask).first {",
  "    let cameraDir = cachesDir.appendingPathComponent(\"Camera\", isDirectory: true)",
  "    try? fileManager.createDirectory(at: cameraDir, withIntermediateDirectories: true)",
  "    excludeUrl(cameraDir)",
  "    if let entries = try? fileManager.contentsOfDirectory(at: cameraDir, includingPropertiesForKeys: nil) {",
  "      for entry in entries {",
  "        excludeUrl(entry)",
  "      }",
  "    }",
  "  }",
  "}",
  IOS_NO_BACKUP_BLOCK_END,
];

function applyIosNoBackupAppDelegate(contents) {
  const beginIndex = contents.indexOf(IOS_NO_BACKUP_BLOCK_BEGIN);
  if (beginIndex !== -1) {
    const endIndex = contents.indexOf(IOS_NO_BACKUP_BLOCK_END, beginIndex);
    if (endIndex === -1) {
      throw new Error(
        `[${PLUGIN_NAME}] Found ${IOS_NO_BACKUP_BLOCK_BEGIN} without matching ${IOS_NO_BACKUP_BLOCK_END} in AppDelegate.swift.`,
      );
    }
    const lineStart = contents.lastIndexOf("\n", beginIndex) + 1;
    const indent = contents.slice(lineStart, beginIndex);
    const snippet = IOS_NO_BACKUP_SWIFT_LINES.map((line) => `${indent}${line}`).join("\n");
    return (
      contents.slice(0, lineStart) +
      snippet +
      contents.slice(endIndex + IOS_NO_BACKUP_BLOCK_END.length)
    );
  }
  const match = SWIFT_LAUNCH_ANCHOR.exec(contents);
  if (!match) {
    throw new Error(
      `[${PLUGIN_NAME}] Could not find super.application(..., didFinishLaunchingWithOptions: ...) in AppDelegate.swift.`,
    );
  }
  const indent = match[1] || "    ";
  const snippet = IOS_NO_BACKUP_SWIFT_LINES.map((line) => `${indent}${line}`).join("\n");
  return contents.replace(SWIFT_LAUNCH_ANCHOR, `${snippet}\n${match[0]}`);
}

function withFieldopsIosNoBackup(config) {
  return withAppDelegate(config, (appDelegateConfig) => {
    if (appDelegateConfig.modResults.language !== "swift") {
      throw new Error(
        `[${PLUGIN_NAME}] Only Swift AppDelegate is supported (received ${appDelegateConfig.modResults.language}).`,
      );
    }
    appDelegateConfig.modResults.contents = applyIosNoBackupAppDelegate(
      appDelegateConfig.modResults.contents,
    );
    return appDelegateConfig;
  });
}

module.exports = createRunOncePlugin(withFieldopsIosNoBackup, PLUGIN_NAME, "1.0.0");
module.exports.applyIosNoBackupAppDelegate = applyIosNoBackupAppDelegate;
module.exports.IOS_NO_BACKUP_BLOCK_BEGIN = IOS_NO_BACKUP_BLOCK_BEGIN;
module.exports.IOS_NO_BACKUP_SWIFT_LINES = IOS_NO_BACKUP_SWIFT_LINES;
