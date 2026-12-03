package org.masarx.fieldops.locationfixture;

import android.accessibilityservice.AccessibilityServiceInfo;
import android.app.Activity;
import android.app.Instrumentation;
import android.app.UiAutomation;
import android.graphics.Rect;
import android.location.Location;
import android.os.Bundle;
import android.os.SystemClock;
import android.view.accessibility.AccessibilityNodeInfo;
import android.view.accessibility.AccessibilityWindowInfo;

import com.google.android.gms.location.FusedLocationProviderClient;
import com.google.android.gms.location.LocationServices;
import com.google.android.gms.tasks.Tasks;

import java.util.List;

public final class LocationFixture extends Instrumentation {
    private static final List<String> PERMISSION_CONTROLLERS = List.of(
            "com.android.permissioncontroller", "com.google.android.permissioncontroller");
    private Bundle arguments;

    @Override
    public void onCreate(Bundle arguments) {
        super.onCreate(arguments);
        this.arguments = arguments;
        start();
    }

    private Rect waitForForegroundPermissionButton(Bundle result) {
        UiAutomation automation = getUiAutomation();
        AccessibilityServiceInfo service = automation.getServiceInfo();
        service.flags |= AccessibilityServiceInfo.FLAG_REPORT_VIEW_IDS
                | AccessibilityServiceInfo.FLAG_RETRIEVE_INTERACTIVE_WINDOWS;
        automation.setServiceInfo(service);
        // PermissionController owns a separate window from the app under test.
        boolean sawPermissionWindow = false;
        boolean sawGrantButton = false;
        long deadline = SystemClock.uptimeMillis() + 10_000;
        while (SystemClock.uptimeMillis() < deadline) {
            for (AccessibilityWindowInfo window : automation.getWindows()) {
                AccessibilityNodeInfo root = window.getRoot();
                if (root == null) continue;
                String owner = String.valueOf(root.getPackageName());
                if (!PERMISSION_CONTROLLERS.contains(owner)) continue;
                sawPermissionWindow = true;
                // Android can rename the manifest package independently of the resource package.
                for (String namespace : PERMISSION_CONTROLLERS) {
                    String id = namespace + ":id/permission_allow_foreground_only_button";
                    for (AccessibilityNodeInfo button : root.findAccessibilityNodeInfosByViewId(id)) {
                        sawGrantButton = true;
                        Rect bounds = new Rect();
                        button.getBoundsInScreen(bounds);
                        if (button.isVisibleToUser() && button.isEnabled() && !bounds.isEmpty()) {
                            result.putBoolean("fieldops_permission_namespace_differs", !namespace.equals(owner));
                            return bounds;
                        }
                    }
                }
            }
            SystemClock.sleep(100);
        }
        result.putString("fieldops_location", sawGrantButton ? "permission-control-not-interactable"
                : sawPermissionWindow ? "permission-control-missing" : "permission-window-missing");
        return null;
    }

    @Override
    public void onStart() {
        Bundle result = new Bundle();
        String stage = "input";
        try {
            if ("permission-bounds".equals(arguments.getString("mode"))) {
                stage = "permission-automation-error";
                Rect bounds = waitForForegroundPermissionButton(result);
                if (bounds == null) {
                    finish(Activity.RESULT_CANCELED, result);
                    return;
                }
                result.putString("fieldops_permission_bounds",
                        bounds.left + "," + bounds.top + "," + bounds.right + "," + bounds.bottom);
                result.putString("fieldops_location", "permission-visible");
                finish(Activity.RESULT_OK, result);
                return;
            }
            FusedLocationProviderClient provider = LocationServices.getFusedLocationProviderClient(getTargetContext());
            if ("clear".equals(arguments.getString("mode"))) {
                stage = "clear-mock-mode";
                Tasks.await(provider.setMockMode(false));
                result.putString("fieldops_location", "cleared");
                finish(Activity.RESULT_OK, result);
                return;
            }
            double latitude = Double.parseDouble(arguments.getString("latitude", "NaN"));
            double longitude = Double.parseDouble(arguments.getString("longitude", "NaN"));
            if (!Double.isFinite(latitude) || !Double.isFinite(longitude)
                    || Math.abs(latitude) > 90 || Math.abs(longitude) > 180) {
                throw new IllegalArgumentException("Invalid generated coordinate");
            }

            Location fix = new Location("fused");
            fix.setLatitude(latitude);
            fix.setLongitude(longitude);
            fix.setAccuracy(5);
            fix.setTime(System.currentTimeMillis());
            fix.setElapsedRealtimeNanos(SystemClock.elapsedRealtimeNanos());
            stage = "mock-mode";
            Tasks.await(provider.setMockMode(true));
            stage = "mock-location";
            Tasks.await(provider.setMockLocation(fix));

            result.putString("fieldops_location", "fixture");
            finish(Activity.RESULT_OK, result);
        } catch (Exception error) {
            result.putString("fieldops_location", stage);
            finish(Activity.RESULT_CANCELED, result);
        }
    }
}
