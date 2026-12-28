package com.mewcode.config;

import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;

import java.net.InetSocketAddress;
import java.net.Proxy;
import java.net.URI;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

import static org.junit.jupiter.api.Assertions.*;

class NetworkProxyTest {

    @AfterEach
    void tearDown() {
        NetworkProxy.resetForTest();
    }

    private static ProxyYamlConfig cfg(Boolean enabled, String host, Integer port, String noProxy) {
        ProxyYamlConfig c = new ProxyYamlConfig();
        c.setEnabled(enabled);
        c.setHost(host);
        c.setPort(port);
        c.setNoProxy(noProxy);
        return c;
    }

    @Test
    void explicitDisableWinsOverEnvironment() {
        var s = NetworkProxy.resolve(cfg(false, "127.0.0.1", 7890, null),
                Map.of("HTTPS_PROXY", "http://proxy.env:8080"));
        assertFalse(s.enabled());
        assertEquals("config", s.source());
    }

    @Test
    void enabledConfigUsesHostAndPort() {
        var s = NetworkProxy.resolve(cfg(true, " 127.0.0.1 ", 7890, "corp.example,*.internal"),
                Map.of("HTTPS_PROXY", "http://proxy.env:8080"));
        assertTrue(s.enabled());
        assertEquals("127.0.0.1", s.host());
        assertEquals(7890, s.port());
        assertEquals("config", s.source());
        assertTrue(s.noProxy().contains("corp.example"));
        assertTrue(s.noProxy().contains("*.internal"));
        assertTrue(s.noProxy().contains("localhost"));
        assertTrue(s.noProxy().contains("127.0.0.1"));
        assertTrue(s.noProxy().contains("::1"));
    }

    @Test
    void hostWithoutEnabledTreatedAsEnabled() {
        var s = NetworkProxy.resolve(cfg(null, "proxy.local", 8888, null), Map.of());
        assertTrue(s.enabled());
        assertEquals("proxy.local", s.host());
        assertEquals(8888, s.port());
        assertEquals("config", s.source());
    }

    @Test
    void incompleteConfigFallsBackToDisabledNotEnv() {
        var s = NetworkProxy.resolve(cfg(true, "", null, null),
                Map.of("HTTPS_PROXY", "http://proxy.env:8080"));
        assertFalse(s.enabled());
        assertEquals("config", s.source());
    }

    @Test
    void envFallbackOrderAndNoProxy() {
        Map<String, String> env = new HashMap<>();
        env.put("HTTP_PROXY", "http://http.proxy:1111");
        env.put("HTTPS_PROXY", "https://https.proxy:2222");
        env.put("NO_PROXY", "example.com, .corp.local");
        var s = NetworkProxy.resolve(null, env);
        assertTrue(s.enabled());
        assertEquals("https.proxy", s.host());
        assertEquals(2222, s.port());
        assertEquals("env", s.source());
        assertTrue(s.noProxy().contains("example.com"));
        assertTrue(s.noProxy().contains(".corp.local"));

        env.put("MEWCODE_PROXY", "mew.proxy:3333");
        s = NetworkProxy.resolve(null, env);
        assertEquals("mew.proxy", s.host());
        assertEquals(3333, s.port());
    }

    @Test
    void invalidEnvUrlIgnored() {
        var s = NetworkProxy.resolve(null, Map.of("HTTPS_PROXY", "socks9://bad"));
        assertFalse(s.enabled());
        assertEquals("env", s.source());
    }

    @Test
    void selectorBypassesLocalAndMatchesNoProxy() throws Exception {
        NetworkProxy.configure(new AppConfig() {{
            setProxy(cfg(true, "127.0.0.1", 7890, "example.com,*.internal"));
        }});
        assertEquals(Proxy.NO_PROXY, NetworkProxy.selector().select(URI.create("http://localhost:18888")).get(0));
        assertEquals(Proxy.NO_PROXY, NetworkProxy.selector().select(URI.create("http://127.0.0.1:1")).get(0));
        assertEquals(Proxy.NO_PROXY, NetworkProxy.selector().select(URI.create("https://api.example.com/v1")).get(0));
        assertEquals(Proxy.NO_PROXY, NetworkProxy.selector().select(URI.create("https://a.internal/v1")).get(0));
        Proxy p = NetworkProxy.selector().select(URI.create("https://api.deepseek.com/v1")).get(0);
        assertEquals(Proxy.Type.HTTP, p.type());
        assertEquals(new InetSocketAddress("127.0.0.1", 7890), p.address());
    }

    @Test
    void applySetsSystemPropertiesAndRestoreClears() {
        var prev = NetworkProxy.current();
        NetworkProxy.configure(new AppConfig() {{
            setProxy(cfg(true, "10.0.0.1", 3128, "foo.com"));
        }});
        assertEquals("10.0.0.1", System.getProperty("http.proxyHost"));
        assertEquals("3128", System.getProperty("https.proxyPort"));
        assertTrue(System.getProperty("http.nonProxyHosts").contains("foo.com"));
        var d = NetworkProxy.describe();
        assertEquals(true, d.get("enabled"));
        assertEquals("10.0.0.1", d.get("host"));
        assertEquals(3128, d.get("port"));
        assertEquals("config", d.get("source"));

        NetworkProxy.restore(prev);
        assertNull(System.getProperty("http.proxyHost"));
        assertFalse(NetworkProxy.current().enabled());
    }
}
