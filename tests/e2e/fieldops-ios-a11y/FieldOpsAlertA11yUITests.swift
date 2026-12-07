import XCTest

/// iOS Simulator accessibility audit and alert announcement verification (#1277).
/// Launches FieldOps in its CI-only iOS Simulator harness and verifies every listed
/// alert surface exposes its accessibility label, emits an iOS announcement through
/// the shared StatusText / StatusAnnouncer path, and passes Apple's
/// XCUIApplication.performAccessibilityAudit().
@available(iOS 17.0, *)
final class FieldOpsAlertA11yUITests: XCTestCase {
  private let elementTimeout: TimeInterval = 15

  override func setUpWithError() throws {
    continueAfterFailure = false
  }

  func testFieldOpsAlertsAccessibilityAuditAndAnnouncements() throws {
    let app = XCUIApplication()
    let interruptionMonitor = addUIInterruptionMonitor(withDescription: "System camera permission") { alert in
      let denyButtons = ["Don’t Allow", "Don't Allow", "Deny"]
      for title in denyButtons {
        let button = alert.buttons[title]
        if button.exists {
          button.tap()
          return true
        }
      }
      return false
    }
    defer {
      removeUIInterruptionMonitor(interruptionMonitor)
    }

    app.launch()

    // 1. Composer error and route-load error (<StatusText politeness="assertive">)
    try assertScenario(app, expected: "status_errors")
    let composerExpected = "Enter the required details before using this action."
    let routeLoadExpected = "Request could not be queued or synced. Check connection and the sync queue before trying again."
    try assertElementWithLabel(app, identifier: "fieldops-ios-a11y-composer-error", expectedLabel: composerExpected)
    try assertElementWithLabel(app, identifier: "fieldops-ios-a11y-route-load-error", expectedLabel: routeLoadExpected)
    try assertAnnouncementRecorded(app, expectedSubstring: composerExpected)
    try assertAnnouncementRecorded(app, expectedSubstring: routeLoadExpected)
    try runAccessibilityAudit(app, scenario: "status_errors")

    // 2. Warning toast (ToastHost kind="warning")
    try advanceScenario(app, to: "toast_warning")
    let warningToastExpected = "Scan sent, but the stop has not confirmed it yet. Reopen the stop to check."
    try assertVisibleLabel(app, expectedText: warningToastExpected)
    try assertAnnouncementRecorded(app, expectedSubstring: warningToastExpected)
    try runAccessibilityAudit(app, scenario: "toast_warning")

    // 3. Danger toast (ToastHost kind="danger")
    try advanceScenario(app, to: "toast_danger")
    let dangerToastExpected = "Unable to load stop details."
    try assertVisibleLabel(app, expectedText: dangerToastExpected)
    try assertAnnouncementRecorded(app, expectedSubstring: dangerToastExpected)
    try runAccessibilityAudit(app, scenario: "toast_danger")

    // 4. V2 SyncBanner (offline queued status banner replacing removed BootstrapAuthed banner)
    try advanceScenario(app, to: "sync_banner")
    let syncBannerExpected = "2 pending · offline"
    let syncBanner = app.buttons[syncBannerExpected]
    XCTAssertTrue(
      syncBanner.waitForExistence(timeout: elementTimeout),
      "SyncBanner button with label '\(syncBannerExpected)' must exist in iOS accessibility tree."
    )
    try assertAnnouncementRecorded(app, expectedSubstring: syncBannerExpected)
    try runAccessibilityAudit(app, scenario: "sync_banner")

    // 5. Mixed-currency COD ledger notice (MobileV2CodLedgerScreen)
    try advanceScenario(app, to: "cod_ledger")
    let mixedCurrencyExpected = "This route has COD in more than one currency, so the app cannot record this handover yet. Hand the cash over with your supervisor at the cash desk."
    try assertElementWithLabel(
      app,
      identifier: "mobile-v2-cod-ledger-mixed-currency-notice",
      expectedLabel: mixedCurrencyExpected
    )
    try assertAnnouncementRecorded(app, expectedSubstring: mixedCurrencyExpected)
    try runAccessibilityAudit(app, scenario: "cod_ledger")

    // 6. Device-registration refusal (MobileV2MoreScreen)
    try advanceScenario(app, to: "more_device_refusal")
    let deviceRefusalExpected = "This device could not be registered. Contact your dispatcher."
    try assertElementWithLabel(
      app,
      identifier: "mobile-v2-more-device-registration-refusal",
      expectedLabel: deviceRefusalExpected
    )
    try assertAnnouncementRecorded(app, expectedSubstring: deviceRefusalExpected)
    try runAccessibilityAudit(app, scenario: "more_device_refusal")

    // 7. Stop refresh error (MobileV2StopDetailStateView)
    try advanceScenario(app, to: "stop_refresh_error")
    let stopRefreshTitle = "Couldn't refresh this stop. Showing the last loaded details."
    let stopRefreshAnnouncement = "\(stopRefreshTitle) \(dangerToastExpected)"
    try assertVisibleLabel(app, expectedText: stopRefreshTitle)
    try assertAnnouncementRecorded(app, expectedSubstring: stopRefreshAnnouncement)
    try runAccessibilityAudit(app, scenario: "stop_refresh_error")

    // 8. Scan-reason load error (MobileV2StopParcelScanSheet modal)
    try advanceScenario(app, to: "scan_reasons_error")
    let scanReasonsExpected = "Reasons could not load. Try again, or scan the label with the camera or scanner."
    try assertElementWithLabel(
      app,
      identifier: "mobile-v2-stop-scan-reasons-error",
      expectedLabel: scanReasonsExpected
    )
    try runAccessibilityAudit(app, scenario: "scan_reasons_error")
    try dismissScanSheet(app)
    try assertAnnouncementRecorded(app, expectedSubstring: scanReasonsExpected)

    // 9. Scan submission error (MobileV2StopParcelScanSheet modal)
    try advanceScenario(app, to: "scan_submit_error")
    let scanSubmitExpected = "The scan was not recorded. Check the parcel code and reason, then try again."
    try assertElementWithLabel(
      app,
      identifier: "mobile-v2-stop-scan-status",
      expectedLabel: scanSubmitExpected
    )
    try runAccessibilityAudit(app, scenario: "scan_submit_error")
    try dismissScanSheet(app)
    try assertAnnouncementRecorded(app, expectedSubstring: scanSubmitExpected)

    // 10. PodCaptureError (MobileV2PodScreen)
    try advanceScenario(app, to: "pod_capture_error")
    let capturePhotoButton = app.buttons["Capture parcel photo"]
    XCTAssertTrue(
      capturePhotoButton.waitForExistence(timeout: elementTimeout),
      "POD photo capture button must exist."
    )
    capturePhotoButton.tap()
    dismissSystemPermissionAlertIfPresent(app)
    let podErrorExpected = "Camera permission is required to capture POD evidence."
    try assertVisibleLabel(app, expectedText: podErrorExpected)
    try assertAnnouncementRecorded(app, expectedSubstring: podErrorExpected)
    try runAccessibilityAudit(app, scenario: "pod_capture_error")
  }

  private func assertScenario(_ app: XCUIApplication, expected: String) throws {
    let scenarioElement = app.staticTexts["fieldops-ios-a11y-scenario"]
    XCTAssertTrue(
      scenarioElement.waitForExistence(timeout: elementTimeout),
      "Harness scenario indicator did not appear for \(expected)."
    )
    let predicate = NSPredicate(format: "label == %@", expected)
    let expectation = XCTNSPredicateExpectation(predicate: predicate, object: scenarioElement)
    let result = XCTWaiter.wait(for: [expectation], timeout: elementTimeout)
    XCTAssertEqual(
      result,
      .completed,
      "Expected active scenario '\(expected)', got '\(scenarioElement.label)'."
    )
  }

  private func advanceScenario(_ app: XCUIApplication, to expected: String) throws {
    let nextButton = app.buttons["fieldops-ios-a11y-next"]
    XCTAssertTrue(
      nextButton.waitForExistence(timeout: elementTimeout),
      "Harness advance button did not appear before scenario '\(expected)'."
    )
    nextButton.tap()
    try assertScenario(app, expected: expected)
  }

  private func dismissScanSheet(_ app: XCUIApplication) throws {
    let doneButton = app.buttons["mobile-v2-stop-scan-done"]
    XCTAssertTrue(
      doneButton.waitForExistence(timeout: elementTimeout),
      "Stop parcel scan sheet Done button must exist."
    )
    doneButton.tap()
  }

  private func assertElementWithLabel(
    _ app: XCUIApplication,
    identifier: String,
    expectedLabel: String
  ) throws {
    let element = app.descendants(matching: .any)[identifier]
    XCTAssertTrue(
      element.waitForExistence(timeout: elementTimeout),
      "Expected alert element '\(identifier)' to exist in iOS accessibility tree."
    )
    XCTAssertFalse(
      element.label.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
      "Alert element '\(identifier)' must expose a non-empty accessibility label."
    )
    XCTAssertTrue(
      element.label.contains(expectedLabel),
      "Alert element '\(identifier)' label '\(element.label)' did not contain '\(expectedLabel)'."
    )
  }

  private func assertVisibleLabel(_ app: XCUIApplication, expectedText: String) throws {
    let predicate = NSPredicate(format: "label CONTAINS %@", expectedText)
    let match = app.descendants(matching: .any).matching(predicate).firstMatch
    XCTAssertTrue(
      match.waitForExistence(timeout: elementTimeout),
      "Expected accessible element containing '\(expectedText)' to exist."
    )
  }

  private func assertAnnouncementRecorded(_ app: XCUIApplication, expectedSubstring: String) throws {
    let logElement = app.staticTexts["fieldops-ios-a11y-announcement-log"]
    XCTAssertTrue(
      logElement.waitForExistence(timeout: elementTimeout),
      "Announcement log element must exist."
    )
    let predicate = NSPredicate { object, _ in
      guard let element = object as? XCUIElement else { return false }
      let valueText = (element.value as? String) ?? ""
      return valueText.contains(expectedSubstring)
    }
    let expectation = XCTNSPredicateExpectation(predicate: predicate, object: logElement)
    let result = XCTWaiter.wait(for: [expectation], timeout: elementTimeout)
    let observed = (logElement.value as? String) ?? ""
    XCTAssertEqual(
      result,
      .completed,
      "Expected iOS announcement containing '\(expectedSubstring)', observed '\(observed)'."
    )
  }

  private func dismissSystemPermissionAlertIfPresent(_ app: XCUIApplication) {
    let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
    let systemAlert = springboard.alerts.firstMatch
    if systemAlert.waitForExistence(timeout: 3) {
      let denyButtons = ["Don’t Allow", "Don't Allow", "Deny"]
      for title in denyButtons {
        let button = systemAlert.buttons[title]
        if button.exists {
          button.tap()
          break
        }
      }
    }
    // Tap a neutral top-inset coordinate so any active UI interruption monitor fires.
    app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.02)).tap()
  }

  private func runAccessibilityAudit(_ app: XCUIApplication, scenario: String) throws {
    var issues: [String] = []
    try app.performAccessibilityAudit { issue in
      issues.append("[\(scenario)] \(issue.compactDescription)")
      // Return true so performAccessibilityAudit collects every issue on the screen before failing.
      return true
    }
    XCTAssertTrue(
      issues.isEmpty,
      "performAccessibilityAudit() reported issues for \(scenario): \(issues.joined(separator: "; "))"
    )
  }
}
