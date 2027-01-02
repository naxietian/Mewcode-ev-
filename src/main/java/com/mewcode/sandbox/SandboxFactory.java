package com.mewcode.sandbox;

/**
 * 根据当前操作系统返回对应的沙箱实现。
 * macOS 使用 seatbelt（sandbox-exec），Linux 使用 bubblewrap（bwrap），
 * Windows 使用 Job Object helper，其他平台返回 null。
 */
public class SandboxFactory {

    private SandboxFactory() {}

    /**
     * 创建当前平台对应的沙箱实例。
     * 不支持的平台返回 null，调用方需判空；是否真正可用还需调用 {@link Sandbox#isAvailable()}。
     */
    public static Sandbox create() {
        String os = System.getProperty("os.name", "").toLowerCase();
        if (os.contains("mac")) {
            return new SeatbeltSandbox();
        }
        if (os.contains("linux")) {
            return new BwrapSandbox();
        }
        if (os.contains("win")) {
            return new WindowsSandbox();
        }
        return null;
    }
}
