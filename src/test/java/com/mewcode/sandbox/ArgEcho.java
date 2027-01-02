package com.mewcode.sandbox;

/**
 * 测试辅助程序：把收到的 argv 原样回显，供 {@link WindowsSandboxTest} 验证
 * helper 的 Windows 命令行引用规则（空格、引号、尾部反斜杠等）。
 */
public final class ArgEcho {

    private ArgEcho() {}

    public static void main(String[] args) {
        StringBuilder sb = new StringBuilder();
        sb.append("count=").append(args.length).append('\n');
        for (String arg : args) {
            sb.append('[').append(arg).append("]\n");
        }
        System.out.print(sb);
        System.out.flush();
    }
}
