// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { transformSync } from "esbuild";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { observeRestart, RESTART_UNKNOWN } from "../../../agents/hermes/dashboard-restart-observer";
import {
  payload,
  compiled,
  running,
  done,
  pending,
  callbacks,
  fixture,
  nativeFixture,
  patch,
  imageStep,
  readEntry,
  apiHarness,
  deferred,
  response,
  providerHarness,
  cleanupNativeFixtures,
} from "./hermes-dashboard-action-polling.fixture";

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  cleanupNativeFixtures();
});

describe.each([
  ["TypeScript", observeRestart],
  ["served runtime", compiled.observeRestart],
] as const)("Hermes restart observer %s", (_name, observe) => {
  it("reports an expired operation without starting another status request", async () => {
    const cb = callbacks();
    observe({ ...cb, deadlineAt: Date.now() - 1 });
    await vi.advanceTimersByTimeAsync(0);
    expect(cb.getActionStatus).not.toHaveBeenCalled();
    expect(cb.onUnknown).toHaveBeenCalledOnce();
    expect(cb.onComplete).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("rejects a late completion when the overall timer has not run yet", async () => {
    const cb = callbacks();
    const read = deferred<typeof done>();
    cb.getActionStatus.mockReturnValue(read.promise);
    observe(cb);
    await vi.advanceTimersByTimeAsync(0);
    vi.setSystemTime(Date.now() + 60_001);
    read.resolve(done);
    await vi.advanceTimersByTimeAsync(0);
    expect(cb.onUnknown).toHaveBeenCalledOnce();
    expect(cb.onStatus).not.toHaveBeenCalled();
    expect(cb.onComplete).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("aborts stalled reads, retries status only, and reports unknown by the overall deadline", async () => {
    const cb = callbacks();
    cb.getActionStatus.mockImplementation(pending);
    observe(cb);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(cb.getActionStatus).toHaveBeenCalledTimes(1);
    expect(cb.getActionStatus.mock.calls[0][0].aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(1_500);
    expect(cb.getActionStatus).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(48_500);
    expect(cb.onUnknown).toHaveBeenCalledTimes(1);
    expect(cb.onComplete).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("recovers after a stalled attempt without replaying the action", async () => {
    const cb = callbacks();
    cb.getActionStatus.mockImplementationOnce(pending).mockResolvedValue(done);
    observe(cb);
    await vi.advanceTimersByTimeAsync(11_500);
    expect(cb.getActionStatus).toHaveBeenCalledTimes(2);
    expect(cb.onComplete).toHaveBeenCalledWith(done, { gateway_shared_with: ["default", "other"] });
    expect(cb.onUnknown).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("preserves transient-error and running-response retries before success", async () => {
    const cb = callbacks();
    cb.getActionStatus
      .mockRejectedValueOnce(new Error("transport"))
      .mockResolvedValueOnce(running)
      .mockResolvedValue(done);
    observe(cb);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(cb.getActionStatus).toHaveBeenCalledTimes(3);
    expect(cb.onComplete).toHaveBeenCalledTimes(1);
    expect(cb.onUnknown).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("reports nonzero completion without a metadata lookup", async () => {
    const cb = callbacks();
    const failed = { running: false, exit_code: 7 };
    cb.getActionStatus.mockResolvedValue(failed);
    observe(cb);
    await vi.advanceTimersByTimeAsync(0);
    expect(cb.onComplete).toHaveBeenCalledWith(failed, null);
    expect(cb.getStatus).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("reports an unavailable terminal result as unknown", async () => {
    const cb = callbacks();
    cb.getActionStatus.mockResolvedValue({ running: false, exit_code: null });
    observe(cb);
    await vi.advanceTimersByTimeAsync(0);
    expect(cb.onUnknown).toHaveBeenCalledOnce();
    expect(cb.onComplete).not.toHaveBeenCalled();
  });

  it("keeps known success when the optional metadata read stalls", async () => {
    const cb = callbacks();
    cb.getStatus.mockImplementation(pending);
    observe(cb);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(cb.onComplete).toHaveBeenCalledWith(done, null);
    expect(cb.getStatus.mock.calls[0][0].aborted).toBe(true);
    expect(cb.onUnknown).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("leaves recognized authentication navigation pending without another request", async () => {
    const cb = callbacks();
    cb.getActionStatus.mockImplementation((_signal, onAuthNavigation) => {
      onAuthNavigation();
      return pending();
    });
    observe(cb);
    await vi.advanceTimersByTimeAsync(59_999);
    expect(cb.getActionStatus).toHaveBeenCalledOnce();
    expect(cb.onUnknown).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(cb.onUnknown).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("cancels pending reads and ignores late rejection after unmount", async () => {
    const cb = callbacks();
    let rejectRead: (error: Error) => void = () => {};
    cb.getActionStatus.mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          rejectRead = reject;
        }),
    );
    const stop = observe(cb);
    await vi.advanceTimersByTimeAsync(0);
    stop();
    rejectRead(new Error("late body rejection"));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(cb.getActionStatus.mock.calls[0][0].aborted).toBe(true);
    expect(cb.onStatus).not.toHaveBeenCalled();
    expect(cb.onComplete).not.toHaveBeenCalled();
    expect(cb.onUnknown).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("clears a scheduled retry on dismissal", async () => {
    const cb = callbacks();
    cb.getActionStatus.mockResolvedValue(running);
    const stop = observe(cb);
    await vi.advanceTimersByTimeAsync(0);
    stop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(cb.getActionStatus).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });
});

it("reproduces the shipped runtime from its maintained TypeScript", () => {
  const result = spawnSync(
    process.execPath,
    [
      "--experimental-strip-types",
      path.join(payload, "build-dashboard-restart-observer.ts"),
      "--check",
    ],
    { encoding: "utf8" },
  );
  expect(result.status, result.stderr).toBe(0);
  expect(compiled.RESTART_UNKNOWN).toBe(RESTART_UNKNOWN);
});

describe.skipIf(!fixture)("Hermes complete pinned source and served assets", () => {
  it("applies the image assembly step offline and removes its build payload", () => {
    const directory = nativeFixture();
    const result = imageStep(directory);
    expect(result.status, result.stderr).toBe(0);
    expect(fs.readdirSync(path.join(directory, "build-payload"))).toEqual([]);
    expect(patch(directory).status).toBe(0);
  });

  it("rejects a changed image payload before modifying Hermes", () => {
    const directory = nativeFixture();
    const original = readEntry(directory);
    expect(imageStep(directory, true).status).not.toBe(0);
    expect(readEntry(directory)).toBe(original);
  });

  it("patches the complete graph offline, changes every JS cache identity, and rejects tampering", () => {
    const directory = nativeFixture();
    expect(patch(directory).status).toBe(0);
    expect(patch(directory).status).toBe(0);
    const dist = path.join(directory, "hermes_cli/web_dist");
    const names = fs.readdirSync(path.join(dist, "assets")).filter((name) => name.endsWith(".js"));
    expect(names.every((name) => /^nc-[a-f0-9]{16}-/.test(name))).toBe(true);
    const scripts = names.map((name) => fs.readFileSync(path.join(dist, "assets", name), "utf8"));
    expect(() => scripts.map((text) => transformSync(text, { loader: "js" }))).not.toThrow();
    const contents = [fs.readFileSync(path.join(dist, "index.html"), "utf8"), ...scripts];
    const references = contents.flatMap((text) =>
      [...text.matchAll(/(?:\.\/|\/?assets\/)([A-Za-z0-9._-]+\.js)/g)].map((match) => match[1]),
    );
    expect(references.every((name) => names.includes(name))).toBe(true);
    const entryName = names.find((name) => name.endsWith("index-CnW5Ca1G.js"))!;
    fs.appendFileSync(path.join(dist, "assets", entryName), "\n// modified\n");
    const result = patch(directory);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("identity changed");
  });

  it("rejects unknown original content before changing either source or assets", () => {
    const directory = nativeFixture();
    const file = path.join(directory, "web/src/contexts/SystemActions.tsx");
    const before = readEntry(directory);
    fs.appendFileSync(file, "\n// unsupported source\n");
    expect(patch(directory).status).not.toBe(0);
    expect(readEntry(directory)).toBe(before);
  });

  describe.each(["source", "bundle"] as const)("%s integration", (variant) => {
    it("preserves terminal success when language changes during stalled metadata near the deadline", async () => {
      const directory = nativeFixture();
      expect(patch(directory).status).toBe(0);
      const acceptedAt = Date.now();
      const api = {
        ...callbacks(),
        restartGateway: vi.fn().mockResolvedValue({ ok: true }),
        updateHermes: vi.fn(),
      };
      api.getActionStatus.mockImplementation(() =>
        Date.now() < acceptedAt + 58_500
          ? Promise.resolve(running)
          : new Promise((resolve) => setTimeout(() => resolve(done), 500)),
      );
      api.getStatus.mockImplementation(pending);
      const harness = providerHarness(directory, variant, api);
      await harness.render().runAction("restart");
      harness.render();
      await vi.advanceTimersByTimeAsync(59_000);
      expect(harness.states[2]).toEqual(done);
      expect(api.getStatus).toHaveBeenCalledOnce();
      const reads = api.getActionStatus.mock.calls.length;
      await vi.advanceTimersByTimeAsync(1_100);
      harness.setMessages({ actionFinished: "Completed" });
      harness.render();
      expect(api.getStatus.mock.calls[0][0].aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1_900);
      expect(harness.render().isBusy).toBe(false);
      expect(harness.states[2]).toEqual(done);
      expect(harness.states[3]).toEqual({ type: "success", message: "Completed" });
      expect(api.getActionStatus).toHaveBeenCalledTimes(reads);
      expect(api.getStatus).toHaveBeenCalledOnce();
      expect(api.restartGateway).toHaveBeenCalledOnce();
      harness.cleanup();
      expect(vi.getTimerCount()).toBe(0);
    });

    it.each(["dismiss", "update"] as const)(
      "cancels restart observation after %s and ignores its late result",
      async (action) => {
        const directory = nativeFixture();
        expect(patch(directory).status).toBe(0);
        const late = deferred<typeof done>();
        const api = {
          ...callbacks(),
          restartGateway: vi.fn().mockResolvedValue({ ok: true }),
          updateHermes: vi.fn().mockResolvedValue({ ok: true }),
        };
        api.getActionStatus.mockReturnValueOnce(late.promise).mockResolvedValue(done);
        const harness = providerHarness(directory, variant, api);
        await harness.render().runAction("restart");
        harness.render();
        await vi.advanceTimersByTimeAsync(0);
        await {
          dismiss: () => harness.render().dismissLog(),
          update: () => harness.render().runAction("update"),
        }[action]();
        harness.render();
        late.resolve(done);
        await vi.advanceTimersByTimeAsync(0);
        expect(api.getActionStatus.mock.calls[0][2].aborted).toBe(true);
        expect(api.getStatus).not.toHaveBeenCalled();
        expect(harness.render().isBusy).toBe(false);
        expect(harness.states[3]).toEqual(
          action === "dismiss" ? null : { type: "success", message: "Finished" },
        );
        expect(api.restartGateway).toHaveBeenCalledOnce();
        harness.cleanup();
        expect(vi.getTimerCount()).toBe(0);
      },
    );

    it(`${variant} preserves the failed action status and error toast`, async () => {
      const directory = nativeFixture();
      expect(patch(directory).status).toBe(0);
      const api = {
        ...callbacks(),
        restartGateway: vi.fn().mockResolvedValue({ ok: true }),
        updateHermes: vi.fn(),
      };
      api.getActionStatus.mockResolvedValue({ running: false, exit_code: 7 });
      const harness = providerHarness(directory, variant, api);
      await harness.render().runAction("restart");
      harness.render();
      await vi.advanceTimersByTimeAsync(0);
      expect(harness.render().isBusy).toBe(false);
      expect(harness.states[2]).toEqual({ running: false, exit_code: 7 });
      expect(harness.states[3]).toEqual({ type: "error", message: "Failed (exit 7)" });
      expect(api.getStatus).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(60_001);
      harness.setMessages({ actionFailed: "Unsuccessful" });
      harness.render();
      await vi.advanceTimersByTimeAsync(0);
      expect(api.getActionStatus).toHaveBeenCalledOnce();
      expect(harness.states[2]).toEqual({ running: false, exit_code: 7 });
      expect(harness.states[3]).toBe(null);
      harness.cleanup();
      expect(vi.getTimerCount()).toBe(0);
    });

    it(`${variant} retains the accepted restart deadline after a language change`, async () => {
      const directory = nativeFixture();
      expect(patch(directory).status).toBe(0);
      const api = {
        ...callbacks(),
        restartGateway: vi.fn().mockResolvedValue({ ok: true }),
        updateHermes: vi.fn(),
      };
      api.getActionStatus.mockImplementation(pending);
      const harness = providerHarness(directory, variant, api);
      await harness.render().runAction("restart");
      harness.render();
      await vi.advanceTimersByTimeAsync(45_000);
      harness.setMessages({ actionFinished: "Completed" });
      harness.render();
      await vi.advanceTimersByTimeAsync(15_000);
      expect(harness.render().isBusy).toBe(false);
      expect(harness.states[3]).toEqual({ type: "error", message: RESTART_UNKNOWN });
      expect(api.restartGateway).toHaveBeenCalledOnce();
      harness.cleanup();
      expect(vi.getTimerCount()).toBe(0);
    });

    it(`${variant} preserves profile routing, headers, credentials, and action query parameters`, async () => {
      const directory = nativeFixture();
      expect(patch(directory).status).toBe(0);
      const native = apiHarness(directory, variant);
      native.fetch.mockResolvedValue(response(200, done));
      native.setProfile("other profile");
      const controller = new AbortController();
      await native.api.getActionStatus("gateway/restart", 71, controller.signal);
      expect(native.fetch.mock.calls[0][0]).toBe(
        "/hermes/api/actions/gateway%2Frestart/status?lines=71",
      );
      expect(native.fetch.mock.calls[0][1].signal).toBe(controller.signal);
      expect(native.fetch.mock.calls[0][1].credentials).toBe("include");
      expect(native.fetch.mock.calls[0][1].headers.get("X-Hermes-Session-Token")).toBe(
        "fixture-token",
      );
      await native.api.getStatus(controller.signal);
      expect(native.fetch.mock.calls[1][0]).toBe("/hermes/api/status?profile=other%20profile");
      await native.fetchJSON("/api/status?profile=explicit", {
        credentials: "omit",
        headers: { "X-Hermes-Session-Token": "custom-token", "X-Fixture": "retained" },
      });
      expect(native.fetch.mock.calls[2][0]).toBe("/hermes/api/status?profile=explicit");
      expect(native.fetch.mock.calls[2][1].credentials).toBe("omit");
      expect(native.fetch.mock.calls[2][1].headers.get("X-Hermes-Session-Token")).toBe(
        "custom-token",
      );
      expect(native.fetch.mock.calls[2][1].headers.get("X-Fixture")).toBe("retained");
    });

    it.each(["fetch", "401 reject", "401 resolve"] as const)(
      "prevents auth side effects when cancellation precedes %s settlement",
      async (phase) => {
        const directory = nativeFixture();
        expect(patch(directory).status).toBe(0);
        const native = apiHarness(directory, variant);
        const controller = new AbortController();
        const body = deferred<unknown>();
        const fetched = deferred<ReturnType<typeof response>>();
        const unauthorized = { ...response(401, {}), clone: () => ({ json: () => body.promise }) };
        native.fetch.mockReturnValue(
          phase === "fetch" ? fetched.promise : Promise.resolve(unauthorized),
        );
        const navigation = vi.fn();
        const request = native.api.getActionStatus(
          "gateway-restart",
          200,
          controller.signal,
          navigation,
        );
        const rejected = expect(request).rejects.toThrow("Request cancelled");
        await vi.advanceTimersByTimeAsync(0);
        controller.signal.addEventListener(
          "abort",
          () => phase === "401 reject" && body.reject(new Error("body aborted")),
        );
        controller.abort();
        ({
          fetch: () =>
            fetched.resolve(response(401, { error: "session_expired", login_url: "/login" })),
          "401 resolve": () => body.resolve({ error: "session_expired", login_url: "/login" }),
          "401 reject": () => {},
        })[phase]();
        await rejected;
        expect(native.location.reload).not.toHaveBeenCalled();
        expect(native.location.assign).not.toHaveBeenCalled();
        expect(native.storage.setItem).not.toHaveBeenCalled();
        expect(native.storage.removeItem).not.toHaveBeenCalled();
        expect(navigation).not.toHaveBeenCalled();
      },
    );

    it(`${variant} preserves login navigation, stale-token reload-once, and allowed 401 errors`, async () => {
      const directory = nativeFixture();
      expect(patch(directory).status).toBe(0);
      const native = apiHarness(directory, variant);
      const navigation = vi.fn();
      native.fetch.mockResolvedValue(
        response(401, { error: "session_expired", login_url: "/login?next=chat" }),
      );
      const redirected = vi.fn();
      void native.api
        .getActionStatus("gateway-restart", 200, undefined, navigation)
        .then(redirected, redirected);
      await vi.advanceTimersByTimeAsync(0);
      expect(native.location.assign).toHaveBeenCalledWith("/login?next=chat");
      expect(native.storage.setItem).toHaveBeenCalledWith(
        "hermes.lastLocation",
        "/hermes/sessions/one?view=chat",
      );
      expect(navigation).toHaveBeenCalledOnce();
      expect(redirected).not.toHaveBeenCalled();
      native.fetch.mockResolvedValue(response(401, {}));
      const reloaded = vi.fn();
      void native.api
        .getActionStatus("gateway-restart", 200, undefined, navigation)
        .then(reloaded, reloaded);
      await vi.advanceTimersByTimeAsync(0);
      expect(native.location.reload).toHaveBeenCalledOnce();
      expect(reloaded).not.toHaveBeenCalled();
      await expect(native.api.getActionStatus("gateway-restart")).rejects.toThrow(
        "401: fixture error",
      );
      expect(native.location.reload).toHaveBeenCalledOnce();
      native.storage.removeItem("hermes.tokenReloadAttempted");
      await expect(
        native.fetchJSON("/api/auth/me", undefined, { allowUnauthorized: true }),
      ).rejects.toThrow("401: fixture error");
      expect(native.location.reload).toHaveBeenCalledOnce();
    });

    it.each(["fetch", "body"] as const)(
      "bounds a stalled native %s read and recovers on the next status request",
      async (phase) => {
        const directory = nativeFixture();
        expect(patch(directory).status).toBe(0);
        const native = apiHarness(directory, variant);
        native.fetch.mockImplementationOnce(() =>
          phase === "fetch" ? pending() : Promise.resolve({ ...response(200, {}), json: pending }),
        );
        native.fetch.mockResolvedValue(response(200, done));
        const cb = callbacks();
        cb.getActionStatus.mockImplementation((signal, navigation) =>
          native.api.getActionStatus("gateway-restart", 200, signal, navigation),
        );
        observeRestart(cb);
        await vi.advanceTimersByTimeAsync(11_500);
        expect(native.fetch.mock.calls[0][1].signal.aborted).toBe(true);
        expect(cb.onComplete).toHaveBeenCalledOnce();
        expect(native.fetch).toHaveBeenCalledTimes(2);
        expect(native.fetch.mock.calls.every(([, init]) => !init.method)).toBe(true);
        expect(vi.getTimerCount()).toBe(0);
      },
    );

    it(`${variant} retains terminal completion and observes a second manual restart without replay`, async () => {
      const directory = nativeFixture();
      expect(patch(directory).status).toBe(0);
      const api = {
        ...callbacks(),
        restartGateway: vi.fn().mockResolvedValue({ ok: true }),
        updateHermes: vi.fn(),
      };
      const harness = providerHarness(directory, variant, api);
      await harness.render().runAction("restart");
      harness.render();
      await vi.advanceTimersByTimeAsync(0);
      expect(harness.render().isBusy).toBe(false);
      expect(harness.states[3]).toEqual({ type: "success", message: "Shared 2" });
      await vi.advanceTimersByTimeAsync(60_001);
      harness.setMessages({ actionFinished: "Completed" });
      harness.render();
      await vi.advanceTimersByTimeAsync(0);
      expect(api.getActionStatus).toHaveBeenCalledOnce();
      expect(harness.states[3]).toBe(null);
      await harness.render().runAction("restart");
      harness.render();
      await vi.advanceTimersByTimeAsync(0);
      expect(api.restartGateway).toHaveBeenCalledTimes(2);
      expect(api.getActionStatus).toHaveBeenCalledTimes(2);
      harness.cleanup();
      expect(vi.getTimerCount()).toBe(0);
    });

    it(`${variant} leaves a persistent unknown message after a permanently pending request`, async () => {
      const directory = nativeFixture();
      expect(patch(directory).status).toBe(0);
      const api = {
        ...callbacks(),
        restartGateway: vi.fn().mockResolvedValue({ ok: true }),
        updateHermes: vi.fn(),
      };
      api.getActionStatus.mockImplementation(pending);
      const harness = providerHarness(directory, variant, api);
      await harness.render().runAction("restart");
      harness.render();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(harness.render().isBusy).toBe(false);
      expect(harness.states[3]).toEqual({ type: "error", message: RESTART_UNKNOWN });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(harness.states[3]).toEqual({ type: "error", message: RESTART_UNKNOWN });
      expect(api.restartGateway).toHaveBeenCalledOnce();
      harness.cleanup();
      expect(vi.getTimerCount()).toBe(0);
    });
  });
});
