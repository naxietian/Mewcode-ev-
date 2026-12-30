package com.mewcode.security;

import org.eclipse.jetty.server.HttpConfiguration;
import org.eclipse.jetty.server.HttpConnectionFactory;
import org.eclipse.jetty.server.Server;
import org.eclipse.jetty.server.ServerConnector;
import org.eclipse.jetty.server.SslConnectionFactory;
import org.eclipse.jetty.util.ssl.SslContextFactory;

import java.io.ByteArrayOutputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.KeyFactory;
import java.security.KeyStore;
import java.security.PrivateKey;
import java.security.SecureRandom;
import java.security.cert.Certificate;
import java.security.cert.CertificateFactory;
import java.security.cert.X509Certificate;
import java.security.spec.PKCS8EncodedKeySpec;
import java.util.ArrayList;
import java.util.Base64;
import java.util.Collection;
import java.util.List;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * 远程模式 HTTPS/WSS 支持（v0.4.0）。把 PEM 证书链 + 未加密私钥（PKCS#8，或 RSA PKCS#1）
 * 加载进内存 KeyStore 并构建 Jetty SSL 连接器。
 *
 * <p>不支持带口令的 PEM（BEGIN ENCRYPTED PRIVATE KEY）与 SEC1 EC 私钥；如需要请先用
 * {@code openssl pkcs8 -topk8 -nocrypt} 转换，文档 {@code docs/security.md} 有命令示例。
 */
public final class TlsSupport {

    private static final Pattern CERT = Pattern.compile(
            "-----BEGIN CERTIFICATE-----(.*?)-----END CERTIFICATE-----", Pattern.DOTALL);
    private static final Pattern PKCS8 = Pattern.compile(
            "-----BEGIN PRIVATE KEY-----(.*?)-----END PRIVATE KEY-----", Pattern.DOTALL);
    private static final Pattern PKCS1_RSA = Pattern.compile(
            "-----BEGIN RSA PRIVATE KEY-----(.*?)-----END RSA PRIVATE KEY-----", Pattern.DOTALL);

    private TlsSupport() {
    }

    /** 参数校验（在绑定端口前调用，给出可读错误）。 */
    public static void validate(String certPath, String keyPath) {
        if (certPath == null || certPath.isBlank() || keyPath == null || keyPath.isBlank()) {
            throw new IllegalArgumentException("--tls-cert 与 --tls-key 必须同时提供（PEM 文件路径）");
        }
        Path cert = Path.of(certPath);
        Path key = Path.of(keyPath);
        if (!Files.isRegularFile(cert) || !Files.isReadable(cert)) {
            throw new IllegalArgumentException("TLS 证书文件不存在或不可读: " + certPath);
        }
        if (!Files.isRegularFile(key) || !Files.isReadable(key)) {
            throw new IllegalArgumentException("TLS 私钥文件不存在或不可读: " + keyPath);
        }
    }

    /**
     * 构建 Jetty SSL 连接器（自定义 connector 需自行设置 host/port，Javalin 不会覆盖）。
     *
     * @param httpConfig Javalin 传入的 HttpConfiguration
     * @param server     Jetty Server
     * @param certPath   PEM 证书链路径
     * @param keyPath    PEM 私钥路径（未加密 PKCS#8 / RSA PKCS#1）
     * @param host       绑定地址（如 127.0.0.1 / 0.0.0.0）
     * @param port       绑定端口（0 表示随机）
     */
    public static ServerConnector createConnector(Server server, HttpConfiguration httpConfig,
                                                  String certPath, String keyPath,
                                                  String host, int port) {
        validate(certPath, keyPath);
        SslContextFactory.Server ssl = new SslContextFactory.Server();
        ssl.setKeyStore(buildKeyStore(certPath, keyPath));
        ssl.setKeyStorePassword(KEYSTORE_PASSWORD);
        ssl.setKeyManagerPassword(KEYSTORE_PASSWORD);
        ssl.setIncludeProtocols("TLSv1.2", "TLSv1.3");
        ServerConnector connector = new ServerConnector(server,
                new SslConnectionFactory(ssl, "http/1.1"),
                new HttpConnectionFactory(httpConfig));
        connector.setHost(host);
        connector.setPort(port);
        return connector;
    }

    private static final String KEYSTORE_PASSWORD = "mewcode-tls";

    private static KeyStore buildKeyStore(String certPath, String keyPath) {
        try {
            List<X509Certificate> chain = readCertificates(Path.of(certPath));
            PrivateKey key = readPrivateKey(Path.of(keyPath));
            KeyStore ks = KeyStore.getInstance("PKCS12");
            ks.load(null, null);
            ks.setKeyEntry("mewcode", key, KEYSTORE_PASSWORD.toCharArray(),
                    chain.toArray(new Certificate[0]));
            return ks;
        } catch (IllegalArgumentException e) {
            throw e;
        } catch (Exception e) {
            throw new IllegalArgumentException("加载 TLS 证书/私钥失败: " + e.getMessage(), e);
        }
    }

    private static List<X509Certificate> readCertificates(Path certFile) throws Exception {
        String pem = Files.readString(certFile, StandardCharsets.UTF_8);
        Matcher m = CERT.matcher(pem);
        List<X509Certificate> certs = new ArrayList<>();
        CertificateFactory cf = CertificateFactory.getInstance("X.509");
        while (m.find()) {
            byte[] der = Base64.getMimeDecoder().decode(m.group(1));
            certs.add((X509Certificate) cf.generateCertificate(new java.io.ByteArrayInputStream(der)));
        }
        if (certs.isEmpty()) {
            throw new IllegalArgumentException("证书文件未包含 PEM CERTIFICATE 块: " + certFile);
        }
        return certs;
    }

    private static PrivateKey readPrivateKey(Path keyFile) throws Exception {
        String pem = Files.readString(keyFile, StandardCharsets.UTF_8);
        Matcher p8 = PKCS8.matcher(pem);
        if (p8.find()) {
            byte[] der = Base64.getMimeDecoder().decode(p8.group(1));
            return decodePkcs8(der, keyFile);
        }
        Matcher p1 = PKCS1_RSA.matcher(pem);
        if (p1.find()) {
            byte[] pkcs1 = Base64.getMimeDecoder().decode(p1.group(1));
            return decodePkcs8(wrapRsaPkcs1InPkcs8(pkcs1), keyFile);
        }
        if (pem.contains("BEGIN ENCRYPTED PRIVATE KEY")) {
            throw new IllegalArgumentException("不支持带口令的 PEM 私钥，请先转换: openssl pkcs8 -topk8 -nocrypt -in key.pem -out key-pkcs8.pem");
        }
        if (pem.contains("BEGIN EC PRIVATE KEY")) {
            throw new IllegalArgumentException("不支持 SEC1 EC 私钥，请转换为 PKCS#8: openssl pkcs8 -topk8 -nocrypt -in key.pem -out key-pkcs8.pem");
        }
        throw new IllegalArgumentException("私钥文件不是受支持的 PEM 私钥（需 PKCS#8 或 RSA PKCS#1）: " + keyFile);
    }

    private static PrivateKey decodePkcs8(byte[] der, Path keyFile) throws Exception {
        PKCS8EncodedKeySpec spec = new PKCS8EncodedKeySpec(der);
        for (String algo : new String[]{"RSA", "EC", "Ed25519"}) {
            try {
                return KeyFactory.getInstance(algo).generatePrivate(spec);
            } catch (Exception ignored) {
                // 尝试下一个算法
            }
        }
        throw new IllegalArgumentException("无法解析 PEM 私钥（RSA/EC/Ed25519 PKCS#8）: " + keyFile);
    }

    /** 把 PKCS#1 RSAPrivateKey 包进 PKCS#8 PrivateKeyInfo（version=0, rsaEncryption+NULL, OCTET STRING）。 */
    static byte[] wrapRsaPkcs1InPkcs8(byte[] pkcs1) {
        byte[] algId = new byte[]{
                0x30, 0x0d,
                0x06, 0x09, 0x2a, (byte) 0x86, 0x48, (byte) 0x86, (byte) 0xf7, 0x0d, 0x01, 0x01, 0x01,
                0x05, 0x00
        };
        byte[] version = new byte[]{0x02, 0x01, 0x00};
        byte[] octet = derTag(0x04, pkcs1);
        ByteArrayOutputStream body = new ByteArrayOutputStream();
        body.writeBytes(version);
        body.writeBytes(algId);
        body.writeBytes(octet);
        return derTag(0x30, body.toByteArray());
    }

    private static byte[] derTag(int tag, byte[] content) {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        out.write(tag);
        int len = content.length;
        if (len < 0x80) {
            out.write(len);
        } else if (len < 0x100) {
            out.write(0x81);
            out.write(len);
        } else if (len < 0x10000) {
            out.write(0x82);
            out.write(len >>> 8);
            out.write(len & 0xff);
        } else {
            out.write(0x83);
            out.write(len >>> 16);
            out.write((len >>> 8) & 0xff);
            out.write(len & 0xff);
        }
        out.writeBytes(content);
        return out.toByteArray();
    }

    /** 生成一个随机密钥库口令（仅用于内存 KeyStore，不必持久）。 */
    static String randomPassword() {
        byte[] bytes = new byte[16];
        new SecureRandom().nextBytes(bytes);
        return Base64.getEncoder().encodeToString(bytes);
    }
}
