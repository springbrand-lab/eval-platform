import { afterEach, describe, expect, it, vi } from "vitest";

afterEach(() => {
  vi.resetModules();
  delete (window as unknown as Record<string, unknown>).__POWERED_BY_WUJIE__;
  delete (window as unknown as Record<string, unknown>).$wujie;
});

describe("inside the main App", () => {
  it("shows the main App's appearance and follows its changes", async () => {
    const handlers = new Map<string, (value: string) => void>();
    Object.assign(window, {
      __POWERED_BY_WUJIE__: true,
      $wujie: {
        props: { theme: () => "dark", accessToken: async () => null, navigate: () => undefined, openCommandMenu: () => undefined },
        bus: { $on: (event: string, fn: (value: string) => void) => handlers.set(event, fn), $off: (event: string) => handlers.delete(event) },
      },
    });
    const host = await import("./host");
    expect(host.hosted).toBe(true);
    const applied: boolean[] = [];
    const stop = host.followHostTheme((dark) => applied.push(dark));
    handlers.get("springbrand:theme")!("light");
    expect(applied).toEqual([true, false]);
    stop();
    expect(handlers.has("springbrand:theme")).toBe(false);
  });

  it("is not hosted on its own", async () => {
    const host = await import("./host");
    expect(host.hosted).toBe(false);
    const dispatch = document.dispatchEvent;
    host.bridgeHostLayerUpdates()();
    expect(document.dispatchEvent).toBe(dispatch);
  });

  it("forwards only Radix layer updates to the public shadow root and removes the listener on cleanup", async () => {
    const element = document.createElement("div");
    document.body.append(element);
    const shadowRoot = element.attachShadow({ mode: "open" });
    Object.assign(window, { $wujie: { shadowRoot } });
    const host = await import("./host");
    const notified = vi.fn();
    const unrelated = vi.fn();
    const escaped = vi.fn();
    const dispatch = document.dispatchEvent;
    shadowRoot.addEventListener("dismissableLayer.update", notified);
    shadowRoot.addEventListener("click", unrelated);
    element.addEventListener("dismissableLayer.update", escaped);
    const stop = host.bridgeHostLayerUpdates();
    try {
      document.dispatchEvent(new Event("dismissableLayer.update"));
      expect(notified).toHaveBeenCalledTimes(1);
      expect(escaped).not.toHaveBeenCalled();
      document.dispatchEvent(new MouseEvent("click"));
      expect(unrelated).not.toHaveBeenCalled();
      expect(document.dispatchEvent).toBe(dispatch);
      stop();
      document.dispatchEvent(new Event("dismissableLayer.update"));
      expect(notified).toHaveBeenCalledTimes(1);
    } finally { stop(); element.remove(); }
  });
});
