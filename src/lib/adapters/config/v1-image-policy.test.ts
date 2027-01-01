// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { readV1ImagePolicy } from "./v1-image-policy";

const REPOSITORY = "nvidia/nemoclaw/v1/hermes";
const MANIFEST = "application/vnd.docker.distribution.manifest.v2+json";
// The sections in the v0.1.2 Hermes image's label.
const sections = {
  filesystem_policy: {
    include_workdir: false,
    read_only: ["/usr", "/bin", "/sbin", "/lib", "/lib64", "/etc", "/app", "/opt", "/proc"],
    read_write: ["/sandbox", "/tmp", "/dev/null", "/dev/urandom", "/home/node"],
  },
  process: { run_as_user: "10001", run_as_group: "10001" },
  landlock: { compatibility: "best_effort" },
};
const catalog = (policy: Record<string, unknown>) =>
  JSON.stringify({ schema_version: 1, runtime: { policy } });

function blob(value: unknown) {
  const body = JSON.stringify(value);
  return { body, digest: `sha256:${createHash("sha256").update(body).digest("hex")}` };
}

/** A registry with one image for both platforms, whose config has these labels. */
function registry(labels: Record<string, string>) {
  const config = blob({ os: "linux", config: { Labels: labels } });
  const manifest = blob({ mediaType: MANIFEST, config: { digest: config.digest } });
  const index = blob({
    mediaType: "application/vnd.docker.distribution.manifest.list.v2+json",
    manifests: ["amd64", "arm64"].map((architecture) => ({
      digest: manifest.digest,
      platform: { os: "linux", architecture },
    })),
  });
  const cdn = `https://pkg-containers.githubusercontent.com/ghcr1/blobs/${config.digest}`;
  const reply = ({ body, digest }: ReturnType<typeof blob>) =>
    new Response(body, { headers: { "docker-content-digest": digest } });
  const api = `https://ghcr.io/v2/${REPOSITORY}`;
  const routes: Record<string, () => Response> = {
    "https://ghcr.io/token": () => Response.json({ token: "anonymous-registry-token" }),
    [`${api}/manifests/${index.digest}`]: () => reply(index),
    [`${api}/manifests/${manifest.digest}`]: () => reply(manifest),
    [`${api}/blobs/${config.digest}`]: () =>
      new Response(null, { status: 307, headers: { location: cdn } }),
    [cdn]: () => new Response(config.body),
  };
  const scope = `repository:${REPOSITORY}:pull`;
  const challenge = `Bearer realm="https://ghcr.io/token",service="ghcr.io",scope="${scope}"`;
  const askForToken = () =>
    new Response("", { status: 401, headers: { "www-authenticate": challenge } });
  const fetchImpl = vi.fn(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const { origin, pathname } = new URL(input instanceof Request ? input.url : input);
    const needsToken =
      pathname.startsWith("/v2/") && !new Headers(init?.headers).has("authorization");
    return needsToken ? askForToken() : routes[`${origin}${pathname}`]!();
  });
  return { fetchImpl, reference: `ghcr.io/${REPOSITORY}@${index.digest}` };
}

describe("v1 agent image policy (#15574)", () => {
  it("reads the three sections and leaves out the label's other policy fields", async () => {
    const { fetchImpl, reference } = registry({
      "io.nemoclaw.fabric.catalog": catalog({ ...sections, version: 1, network_policies: {} }),
    });
    await expect(readV1ImagePolicy(reference, fetchImpl)).resolves.toEqual(sections);
  });

  it.each([
    ["no catalog label", {}],
    ["a label that isn't JSON", { "io.nemoclaw.fabric.catalog": "{" }],
    [
      "no Landlock section",
      { "io.nemoclaw.fabric.catalog": catalog({ ...sections, landlock: undefined }) },
    ],
    [
      "a filesystem section without paths",
      { "io.nemoclaw.fabric.catalog": catalog({ ...sections, filesystem_policy: {} }) },
    ],
  ])("returns nothing for an image with %s", async (_label, labels) => {
    const { fetchImpl, reference } = registry(labels);
    await expect(readV1ImagePolicy(reference, fetchImpl)).resolves.toBeUndefined();
  });

  it("returns nothing when the registry can't be reached", async () => {
    const { reference } = registry({});
    const offline = vi.fn().mockRejectedValue(new TypeError("fetch failed"));
    await expect(readV1ImagePolicy(reference, offline)).resolves.toBeUndefined();
  });

  it.each([`ghcr.io/${REPOSITORY}:v0.1.2`, `example.com/hermes@sha256:${"a".repeat(64)}`])(
    "makes no request for %s",
    async (reference) => {
      const fetchImpl = vi.fn();
      await expect(readV1ImagePolicy(reference, fetchImpl)).resolves.toBeUndefined();
      expect(fetchImpl).not.toHaveBeenCalled();
    },
  );
});
