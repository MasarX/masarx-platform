// CI-only iOS Simulator accessibility announcement observer (#1277).
// Injected exclusively by scripts/ops/mobile/configure-fieldops-ios-xcuitest.rb
// during iOS Simulator XCUITest builds; never compiled into EAS or store builds.
// Verifies that StatusText / StatusAnnouncer announcements cross the React Native
// iOS bridge into RCTAccessibilityManager before posting UIAccessibilityAnnouncementNotification.

#import <Foundation/Foundation.h>
#import <UIKit/UIKit.h>
#import <objc/runtime.h>
#import <os/log.h>

static void (*sOriginalAnnounceForAccessibility)(id, SEL, NSString *) = NULL;

static void FieldOpsObservedAnnounceForAccessibility(id self, SEL _cmd, NSString *announcement) {
  NSString *safeMessage = [announcement isKindOfClass:[NSString class]] ? announcement : @"";
  os_log(OS_LOG_DEFAULT, "[FIELDOPS_IOS_A11Y_ANNOUNCE] %{public}@", safeMessage);
  if (sOriginalAnnounceForAccessibility != NULL) {
    sOriginalAnnounceForAccessibility(self, _cmd, announcement);
  }
}

@interface FieldOpsIosA11yObserver : NSObject
@end

@implementation FieldOpsIosA11yObserver

+ (void)load {
  static dispatch_once_t onceToken;
  dispatch_once(&onceToken, ^{
    [[NSNotificationCenter defaultCenter]
        addObserverForName:UIApplicationDidFinishLaunchingNotification
                    object:nil
                     queue:[NSOperationQueue mainQueue]
                usingBlock:^(__unused NSNotification *note) {
                  [self installObserver];
                }];
  });
}

+ (void)installObserver {
  static dispatch_once_t installToken;
  dispatch_once(&installToken, ^{
    Class managerClass = objc_getClass("RCTAccessibilityManager");
    if (managerClass == Nil) {
      os_log(OS_LOG_DEFAULT, "[FIELDOPS_IOS_A11Y_OBSERVER_ERROR] RCTAccessibilityManager class not found");
      return;
    }
    SEL selector = sel_registerName("announceForAccessibility:");
    Method method = class_getInstanceMethod(managerClass, selector);
    if (method == NULL) {
      os_log(OS_LOG_DEFAULT, "[FIELDOPS_IOS_A11Y_OBSERVER_ERROR] announceForAccessibility: selector not found");
      return;
    }
    sOriginalAnnounceForAccessibility = (void (*)(id, SEL, NSString *))method_setImplementation(
        method, (IMP)FieldOpsObservedAnnounceForAccessibility);
    os_log(OS_LOG_DEFAULT, "[FIELDOPS_IOS_A11Y_OBSERVER_READY] RCTAccessibilityManager hooked");
  });
}

@end
