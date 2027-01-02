package com.mewcode.sandbox;

import org.junit.jupiter.api.Test;

import java.util.Locale;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertInstanceOf;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.junit.jupiter.api.Assumptions.assumeTrue;

class SandboxFactoryTest {

    @Test
    void createsSandboxForCurrentPlatformWithExpectedCapabilities() {
        String os = System.getProperty("os.name", "").toLowerCase(Locale.ROOT);
        Sandbox sandbox = SandboxFactory.create();

        if (os.contains("mac")) {
            assertInstanceOf(SeatbeltSandbox.class, sandbox);
            assertEquals("seatbelt", sandbox.driverName());
        } else if (os.contains("linux")) {
            assertInstanceOf(BwrapSandbox.class, sandbox);
            assertEquals("bwrap", sandbox.driverName());
        } else if (os.contains("win")) {
            assertInstanceOf(WindowsSandbox.class, sandbox, "Windows 应返回 Job Object 沙箱实现");
            assertEquals("job-object", sandbox.driverName());
            // Job Object 只做资源/生命周期隔离，不提供文件系统与网络隔离
            assertFalse(sandbox.restrictsFilesystem());
            assertFalse(sandbox.restrictsNetwork());
            assumeTrue(sandbox.isAvailable(), "Windows 沙箱 helper 不可用（需要 Windows PowerShell 5.1）");
            return;
        } else {
            assertNull(sandbox, "未知平台应返回 null");
            return;
        }
        assertTrue(sandbox.restrictsFilesystem());
        assertTrue(sandbox.restrictsNetwork());
    }
}
