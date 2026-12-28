package cn.lanstock.app;

import android.content.Context;
import android.os.Build;
import android.os.UserManager;
import android.provider.Settings;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.util.Locale;

/**
 * 向 WebView 暴露当前设备默认名称与 Android 系统用户名。
 * 设备名优先读取系统设置中的用户可见设备名，缺失时回退到厂商 + 型号。
 */
@CapacitorPlugin(name = "SystemIdentity")
public class SystemIdentityPlugin extends Plugin {

    @PluginMethod
    public void getIdentity(PluginCall call) {
        JSObject result = new JSObject();
        result.put("deviceName", resolveDeviceName());
        result.put("username", resolveUsername());
        call.resolve(result);
    }

    private String resolveDeviceName() {
        String name = "";
        try {
            name = Settings.Global.getString(getContext().getContentResolver(), Settings.Global.DEVICE_NAME);
        } catch (Exception ignored) {
            name = "";
        }
        name = name == null ? "" : name.trim();
        if (!name.isEmpty()) {
            return name;
        }

        String manufacturer = Build.MANUFACTURER == null ? "" : Build.MANUFACTURER.trim();
        String model = Build.MODEL == null ? "" : Build.MODEL.trim();
        if (model.isEmpty()) {
            return manufacturer;
        }
        if (manufacturer.isEmpty() || model.toLowerCase(Locale.ROOT).startsWith(manufacturer.toLowerCase(Locale.ROOT))) {
            return model;
        }
        return manufacturer + " " + model;
    }

    private String resolveUsername() {
        try {
            UserManager userManager = (UserManager) getContext().getSystemService(Context.USER_SERVICE);
            if (userManager != null) {
                String value = userManager.getUserName();
                if (value != null && !value.trim().isEmpty()) {
                    return value.trim();
                }
            }
        } catch (Exception ignored) {
            return "";
        }
        return "";
    }
}
