package org.masarx.fieldops.locationfixture;

import android.app.Activity;
import android.app.Instrumentation;
import android.location.Location;
import android.os.Bundle;
import android.os.SystemClock;

import com.google.android.gms.location.FusedLocationProviderClient;
import com.google.android.gms.location.LocationServices;
import com.google.android.gms.tasks.Tasks;

public final class LocationFixture extends Instrumentation {
    private Bundle arguments;

    @Override
    public void onCreate(Bundle arguments) {
        super.onCreate(arguments);
        this.arguments = arguments;
        start();
    }

    @Override
    public void onStart() {
        Bundle result = new Bundle();
        String stage = "input";
        try {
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
