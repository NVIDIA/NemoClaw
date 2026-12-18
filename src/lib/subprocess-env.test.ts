// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { withLocalNoProxy } from "./subprocess-env";

const LOCAL_NO_PROXY =
  "localhost,127.0.0.1,host.docker.internal,host.containers.internal,::1,0.0.0.0,inference.local";

describe("withLocalNoProxy", () => {
  it("does nothing when no proxy vars are present", () => {
    const env: Record<string, string> = { PATH: "/usr/bin" };
    withLocalNoProxy(env);
    expect(env).toEqual({ PATH: "/usr/bin" });
  });

  it("adds local host-bound names to NO_PROXY and no_proxy when HTTP_PROXY is set and NO_PROXY is absent", () => {
    const env: Record<string, string> = { HTTP_PROXY: "http://proxy:8888" };
    withLocalNoProxy(env);
    expect(env.NO_PROXY).toBe(LOCAL_NO_PROXY);
    expect(env.no_proxy).toBe(LOCAL_NO_PROXY);
  });

  it("adds local host-bound names when HTTPS_PROXY is set", () => {
    const env: Record<string, string> = { HTTPS_PROXY: "http://proxy:8888" };
    withLocalNoProxy(env);
    expect(env.NO_PROXY).toBe(LOCAL_NO_PROXY);
    expect(env.no_proxy).toBe(LOCAL_NO_PROXY);
  });

  it("adds local host-bound names when lowercase http_proxy is set", () => {
    const env: Record<string, string> = { http_proxy: "http://proxy:8888" };
    withLocalNoProxy(env);
    expect(env.NO_PROXY).toBe(LOCAL_NO_PROXY);
    expect(env.no_proxy).toBe(LOCAL_NO_PROXY);
  });

  it("adds local host-bound names when lowercase https_proxy is set", () => {
    const env: Record<string, string> = { https_proxy: "http://proxy:8888" };
    withLocalNoProxy(env);
    expect(env.NO_PROXY).toBe(LOCAL_NO_PROXY);
    expect(env.no_proxy).toBe(LOCAL_NO_PROXY);
  });

  it("strips empty segments from a NO_PROXY with doubled or trailing commas", () => {
    const env: Record<string, string> = {
      HTTP_PROXY: "http://proxy:8888",
      NO_PROXY: "corp.internal,,other.com,",
      no_proxy: "corp.internal,,other.com,",
    };
    withLocalNoProxy(env);
    expect(env.NO_PROXY).not.toContain(",,");
    expect(env.NO_PROXY).not.toMatch(/^,|,$/);
    expect(env.NO_PROXY).toContain("corp.internal");
    expect(env.NO_PROXY).toContain("other.com");
    expect(env.NO_PROXY).toContain("localhost");
  });

  it("appends only the missing local entries when NO_PROXY already has localhost", () => {
    const env: Record<string, string> = {
      HTTP_PROXY: "http://proxy:8888",
      NO_PROXY: "example.com,localhost",
      no_proxy: "example.com,localhost",
    };
    withLocalNoProxy(env);
    expect(env.NO_PROXY).toBe(
      "example.com,localhost,127.0.0.1,host.docker.internal,host.containers.internal,::1,0.0.0.0,inference.local",
    );
    expect(env.no_proxy).toBe(
      "example.com,localhost,127.0.0.1,host.docker.internal,host.containers.internal,::1,0.0.0.0,inference.local",
    );
  });

  it("does not duplicate entries when all local hosts are already present", () => {
    const env: Record<string, string> = {
      HTTP_PROXY: "http://proxy:8888",
      NO_PROXY: `${LOCAL_NO_PROXY},corp.internal`,
      no_proxy: `${LOCAL_NO_PROXY},corp.internal`,
    };
    withLocalNoProxy(env);
    expect(env.NO_PROXY).toBe(`${LOCAL_NO_PROXY},corp.internal`);
    expect(env.no_proxy).toBe(`${LOCAL_NO_PROXY},corp.internal`);
  });

  it("preserves existing NO_PROXY entries and adds local hosts", () => {
    const env: Record<string, string> = {
      HTTP_PROXY: "http://proxy:8888",
      NO_PROXY: "corp.internal,.nvidia.com",
      no_proxy: "corp.internal,.nvidia.com",
    };
    withLocalNoProxy(env);
    expect(env.NO_PROXY).toBe(`corp.internal,.nvidia.com,${LOCAL_NO_PROXY}`);
    expect(env.no_proxy).toBe(`corp.internal,.nvidia.com,${LOCAL_NO_PROXY}`);
  });

  it("copies an uppercase-only NO_PROXY exclusion to lowercase consumers", () => {
    const env: Record<string, string> = {
      HTTP_PROXY: "http://proxy:8888",
      NO_PROXY: "corp.internal",
    };

    withLocalNoProxy(env);

    expect(env.NO_PROXY).toBe(`corp.internal,${LOCAL_NO_PROXY}`);
    expect(env.no_proxy).toBe(`corp.internal,${LOCAL_NO_PROXY}`);
  });

  it("copies a lowercase-only no_proxy exclusion to uppercase consumers", () => {
    const env: Record<string, string> = {
      HTTP_PROXY: "http://proxy:8888",
      no_proxy: "corp.internal",
    };

    withLocalNoProxy(env);

    expect(env.NO_PROXY).toBe(`corp.internal,${LOCAL_NO_PROXY}`);
    expect(env.no_proxy).toBe(`corp.internal,${LOCAL_NO_PROXY}`);
  });

  it("unifies distinct uppercase and lowercase proxy exclusions", () => {
    const env: Record<string, string> = {
      HTTP_PROXY: "http://proxy:8888",
      NO_PROXY: "upper.internal",
      no_proxy: "lower.internal",
    };

    withLocalNoProxy(env);

    const expected = `upper.internal,lower.internal,${LOCAL_NO_PROXY}`;
    expect(env.NO_PROXY).toBe(expected);
    expect(env.no_proxy).toBe(expected);
  });

  it("bypasses the host proxy for the managed inference hostname when HTTP_PROXY is set", () => {
    const env: Record<string, string> = { HTTP_PROXY: "http://127.0.0.1:8118" };
    withLocalNoProxy(env);
    expect(env.NO_PROXY?.split(",")).toContain("inference.local");
    expect(env.no_proxy?.split(",")).toContain("inference.local");
  });

  it("bypasses the host proxy for the rootless container host alias when HTTPS_PROXY is set", () => {
    const env: Record<string, string> = { HTTPS_PROXY: "http://127.0.0.1:8118" };
    withLocalNoProxy(env);
    expect(env.NO_PROXY?.split(",")).toContain("host.containers.internal");
    expect(env.no_proxy?.split(",")).toContain("host.containers.internal");
  });

  it.each(["NO_PROXY", "no_proxy"] as const)(
    "does not inject a broad .local suffix or arbitrary *.local hostnames [%s]",
    (key) => {
      const env: Record<string, string> = { HTTP_PROXY: "http://127.0.0.1:8118" };
      withLocalNoProxy(env);

      const parts = (env[key] ?? "").split(",");
      expect(parts).not.toContain(".local");
      expect(parts).not.toContain("*.local");
      expect(parts).not.toContain("evil.local");
      expect(parts).not.toContain("attacker.local");
      expect(parts.filter((p) => p.endsWith(".local"))).toEqual(["inference.local"]);
    },
  );

  it.each(["NO_PROXY", "no_proxy"] as const)(
    "preserves a caller-provided .local entry without expanding the bypass [%s]",
    (key) => {
      const env: Record<string, string> = {
        HTTP_PROXY: "http://127.0.0.1:8118",
        NO_PROXY: "trusted.local",
        no_proxy: "trusted.local",
      };
      withLocalNoProxy(env);

      const parts = (env[key] ?? "").split(",");
      expect(parts).toContain("trusted.local");
      expect(parts).toContain("inference.local");
      expect(parts).not.toContain(".local");
      expect(parts).not.toContain("*.local");
    },
  );
});

describe("buildSubprocessEnv NO_PROXY injection", () => {
  const originalEnv = process.env;

  beforeEach(() => {
    vi.resetModules();
    process.env = { ...originalEnv };
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it("injects local host-bound names when HTTP_PROXY is set and NO_PROXY is absent", async () => {
    process.env.HTTP_PROXY = "http://proxy.example.com:8888";
    delete process.env.NO_PROXY;
    delete process.env.no_proxy;

    const { buildSubprocessEnv } = await import("./subprocess-env");
    const env = buildSubprocessEnv();
    expect(env.NO_PROXY).toBe(LOCAL_NO_PROXY);
    expect(env.no_proxy).toBe(LOCAL_NO_PROXY);
  });

  it("augments an existing NO_PROXY to add local hosts", async () => {
    process.env.HTTP_PROXY = "http://proxy.example.com:8888";
    process.env.NO_PROXY = "corp.internal";
    process.env.no_proxy = "corp.internal";

    const { buildSubprocessEnv } = await import("./subprocess-env");
    const env = buildSubprocessEnv();
    expect(env.NO_PROXY).toBe(`corp.internal,${LOCAL_NO_PROXY}`);
    expect(env.no_proxy).toBe(`corp.internal,${LOCAL_NO_PROXY}`);
  });

  it("does not add NO_PROXY when no proxy is set", async () => {
    delete process.env.HTTP_PROXY;
    delete process.env.HTTPS_PROXY;
    delete process.env.http_proxy;
    delete process.env.https_proxy;
    delete process.env.NO_PROXY;
    delete process.env.no_proxy;

    const { buildSubprocessEnv } = await import("./subprocess-env");
    const env = buildSubprocessEnv();
    expect(env.NO_PROXY).toBeUndefined();
    expect(env.no_proxy).toBeUndefined();
  });

  it("extra vars passed to buildSubprocessEnv override env vars before NO_PROXY injection", async () => {
    process.env.HTTP_PROXY = "http://proxy.example.com:8888";
    delete process.env.NO_PROXY;
    delete process.env.no_proxy;

    const { buildSubprocessEnv } = await import("./subprocess-env");
    const env = buildSubprocessEnv({ MY_TOKEN: "abc123" });
    expect(env.MY_TOKEN).toBe("abc123");
    expect(env.NO_PROXY).toBe(LOCAL_NO_PROXY);
  });

  it("forwards WSL_INTEROP so Windows interop subprocesses work in SSH-to-WSL sessions", async () => {
    process.env.WSL_INTEROP = "/run/WSL/1234_interop";

    const { buildSubprocessEnv, buildMinimalCredentialAdapterEnv } =
      await import("./subprocess-env");
    expect(buildSubprocessEnv().WSL_INTEROP).toBe("/run/WSL/1234_interop");
    expect(buildMinimalCredentialAdapterEnv().WSL_INTEROP).toBeUndefined();
  });
});

describe("buildMinimalCredentialAdapterEnv", () => {
  const originalEnv = process.env;

  beforeEach(() => {
    vi.resetModules();
    process.env = { ...originalEnv };
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it("excludes toolchain, proxy, and unrelated secret-like variables even when ambient", async () => {
    process.env.DOCKER_HOST = "unix:///var/run/docker.sock";
    process.env.KUBECONFIG = "/home/user/.kube/config";
    process.env.SSH_AUTH_SOCK = "/tmp/ssh-agent.sock";
    process.env.HTTP_PROXY = "http://proxy.example.com:8888";
    process.env.HTTPS_PROXY = "http://proxy.example.com:8888";
    process.env.NO_PROXY = "corp.internal";
    process.env.NVIDIA_INFERENCE_API_KEY = "should-not-leak";
    process.env.GITHUB_TOKEN = "should-not-leak";

    const { buildMinimalCredentialAdapterEnv } = await import("./subprocess-env");
    const env = buildMinimalCredentialAdapterEnv();
    expect(env.DOCKER_HOST).toBeUndefined();
    expect(env.KUBECONFIG).toBeUndefined();
    expect(env.SSH_AUTH_SOCK).toBeUndefined();
    expect(env.HTTP_PROXY).toBeUndefined();
    expect(env.HTTPS_PROXY).toBeUndefined();
    expect(env.NO_PROXY).toBeUndefined();
    expect(env.NVIDIA_INFERENCE_API_KEY).toBeUndefined();
    expect(env.GITHUB_TOKEN).toBeUndefined();
  });

  it("includes only the documented runtime and TLS names", async () => {
    process.env.HOME = "/home/user";
    process.env.PATH = "/usr/bin:/bin";
    process.env.NODE_ENV = "production";
    process.env.NODE_EXTRA_CA_CERTS = "/etc/ssl/corp-ca.pem";
    process.env.SSL_CERT_FILE = "/etc/ssl/cert.pem";
    process.env.USER = "someone-else-is-not-included";

    const { buildMinimalCredentialAdapterEnv } = await import("./subprocess-env");
    const env = buildMinimalCredentialAdapterEnv();
    expect(env.HOME).toBe("/home/user");
    expect(env.PATH).toBe("/usr/bin:/bin");
    expect(env.NODE_ENV).toBe("production");
    expect(env.NODE_EXTRA_CA_CERTS).toBe("/etc/ssl/corp-ca.pem");
    expect(env.SSL_CERT_FILE).toBe("/etc/ssl/cert.pem");
    expect(env.USER).toBeUndefined();
  });

  it("merges explicit adapter bootstrap fields via extra", async () => {
    const { buildMinimalCredentialAdapterEnv } = await import("./subprocess-env");
    const env = buildMinimalCredentialAdapterEnv({
      NEMOCLAW_HTTPS_PIN_RUNTIME_ADAPTER_PORT: "9999",
    });
    expect(env.NEMOCLAW_HTTPS_PIN_RUNTIME_ADAPTER_PORT).toBe("9999");
  });

  it("does not inject NO_PROXY the way buildSubprocessEnv does, since PROXY vars are never forwarded", async () => {
    process.env.HTTP_PROXY = "http://proxy.example.com:8888";
    delete process.env.NO_PROXY;
    delete process.env.no_proxy;

    const { buildMinimalCredentialAdapterEnv } = await import("./subprocess-env");
    const env = buildMinimalCredentialAdapterEnv();
    expect(env.NO_PROXY).toBeUndefined();
    expect(env.no_proxy).toBeUndefined();
  });
});
