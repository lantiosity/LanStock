package cn.lanstock.app;

import static org.junit.Assert.assertTrue;

import android.content.Context;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import org.junit.Test;
import org.junit.runner.RunWith;

/**
 * Instrumented test, which will execute on an Android device.
 *
 * @see <a href="http://d.android.com/tools/testing">Testing documentation</a>
 */
@RunWith(AndroidJUnit4.class)
public class ExampleInstrumentedTest {

    @Test
    public void useAppContext() {
        // Context of the app under test: 正式包为 cn.lanstock.app，联网联调包为 cn.lanstock.app.e2e。
        Context appContext = InstrumentationRegistry.getInstrumentation().getTargetContext();
        String packageName = appContext.getPackageName();
        assertTrue(
            "unexpected applicationId: " + packageName,
            disallowUnexpectedPackage(packageName) && "LanStock".equals(appContext.getString(R.string.app_name))
        );
    }

    private static boolean disallowUnexpectedPackage(String packageName) {
        return "cn.lanstock.app".equals(packageName) || "cn.lanstock.app.e2e".equals(packageName);
    }
}
