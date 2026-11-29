package fieldops.detox;

import android.app.Activity;
import android.content.Context;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import androidx.test.rule.ActivityTestRule;
import com.wix.detox.Detox;
import org.junit.Test;
import org.junit.runner.RunWith;

@RunWith(AndroidJUnit4.class)
public class DetoxTest {
    @Test
    public void runDetoxTests() throws ClassNotFoundException {
        Context app = InstrumentationRegistry.getInstrumentation().getTargetContext();
        String activity = app.getPackageManager().getLaunchIntentForPackage(app.getPackageName())
                .getComponent().getClassName();
        Detox.runTests(new ActivityTestRule<>(Class.forName(activity).asSubclass(Activity.class), false, false));
    }
}
