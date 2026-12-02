import { act, useState } from "react";
import { expect, it, vi } from "vitest";
import { click, render } from "@/test/render";
import { bridgeHostLayerUpdates } from "@/lib/host";
import { ConfirmDialog, Dialog } from "./dialog";

async function pointerClick(element: Element) {
  await act(async () => {
    for (const type of ["pointerdown", "mousedown", "pointerup", "mouseup", "click"]) {
      element.dispatchEvent(new MouseEvent(type, { bubbles: true, composed: true, cancelable: true, button: 0 }));
    }
  });
}

/** Wujie delegates document subscriptions to the shadow root, but not dispatchEvent. */
function shadowDocument() {
  const host = document.createElement("div");
  document.body.append(host);
  const shadow = host.attachShadow({ mode: "open" });
  const body = document.createElement("body");
  shadow.append(body);
  const originalAdd = document.addEventListener.bind(document);
  const originalRemove = document.removeEventListener.bind(document);
  const bodySpy = vi.spyOn(document, "body", "get").mockReturnValue(body);
  const addSpy = vi.spyOn(document, "addEventListener").mockImplementation((type, listener, options) => {
    if (type === "keydown" || type === "selectionchange") originalAdd(type, listener, options);
    else shadow.addEventListener(type, listener, options);
  });
  const removeSpy = vi.spyOn(document, "removeEventListener").mockImplementation((type, listener, options) => {
    if (type === "keydown" || type === "selectionchange") originalRemove(type, listener, options);
    else shadow.removeEventListener(type, listener, options);
  });
  const previousWujie = (window as unknown as Record<string, unknown>).$wujie;
  Object.assign(window, { $wujie: { shadowRoot: shadow } });
  const stopBridge = bridgeHostLayerUpdates();
  return { body, restore() {
    stopBridge();
    removeSpy.mockRestore(); addSpy.mockRestore(); bodySpy.mockRestore();
    if (previousWujie === undefined) delete (window as unknown as Record<string, unknown>).$wujie;
    else Object.assign(window, { $wujie: previousWujie });
    host.remove();
  } };
}

// Let Radix install its deferred pointer listener before interacting.
const ready = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
const button = (root: ParentNode, text: string) => [...root.querySelectorAll("button")].find((el) => el.textContent === text)!;
const escape = (target: HTMLElement) => act(async () => { target.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, composed: true })); });

it.each(["center", "right"] as const)("keeps %s dialog controls interactive in a shadow DOM host and retains dismissal", async (placement) => {
  const { body, restore } = shadowDocument();
  const close = vi.fn();
  function Fixture() {
    const [open, setOpen] = useState(true);
    const [tab, setTab] = useState("结果");
    return <><button onClick={() => setOpen(true)}>打开结果</button><Dialog open={open} onClose={() => { close(); setOpen(false); }} title="采样结果" placement={placement}>
      <button onClick={() => setTab("执行过程")}>执行过程</button><output>{tab}</output>
    </Dialog></>;
  }
  const view = await render(<Fixture />);
  try {
    await ready();
    expect(getComputedStyle(body).pointerEvents).toBe("none");
    expect(getComputedStyle(button(body, "执行过程")).pointerEvents).toBe("auto");
    await pointerClick(button(body, "执行过程"));
    expect(body.querySelector("output")?.textContent).toBe("执行过程");
    expect(close).not.toHaveBeenCalled();
    await pointerClick(body);
    expect(close).toHaveBeenCalledTimes(1);
    expect(body.querySelector('[role="dialog"]')).toBeNull();
    expect(body.style.pointerEvents).toBe("");
    await click(button(body, "打开结果")); await ready();
    await escape(body);
    expect(close).toHaveBeenCalledTimes(2);
    expect(body.querySelector('[role="dialog"]')).toBeNull();
    await click(button(body, "打开结果")); await ready();
    await pointerClick(body.querySelector('[aria-label="关闭"]')!);
    expect(close).toHaveBeenCalledTimes(3);
  } finally { await view.unmount(); restore(); }
});

it("keeps confirmation controls interactive without confirming or closing on a backdrop click", async () => {
  const { body, restore } = shadowDocument();
  const confirm = vi.fn();
  const close = vi.fn();
  const view = await render(<ConfirmDialog open title="确认删除" description="删除此项目？" onClose={close} onConfirm={confirm} />);
  try {
    await ready();
    expect(getComputedStyle(body).pointerEvents).toBe("none");
    expect(getComputedStyle(button(body, "确认")).pointerEvents).toBe("auto");
    await pointerClick(body);
    expect(confirm).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
    await pointerClick(button(body, "确认"));
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(close).not.toHaveBeenCalled();
    await pointerClick(button(body, "取消"));
    expect(close).toHaveBeenCalledTimes(1);
  } finally { await view.unmount(); restore(); }
});

it("closes only the nested trajectory drawer on Escape and restores the result drawer", async () => {
  const { body, restore } = shadowDocument();
  const close = vi.fn();
  function Fixture() {
    const [trace, setTrace] = useState(false);
    return <Dialog open title="采样结果" placement="right" onClose={close}>
      <button onClick={() => setTrace(true)}>查看原始轨迹</button>
      <Dialog open={trace} title="原始轨迹" placement="right" onClose={() => setTrace(false)}><button>轨迹内容</button></Dialog>
    </Dialog>;
  }
  const view = await render(<Fixture />);
  try {
    await ready();
    await pointerClick(button(body, "查看原始轨迹")); await ready();
    expect(body.querySelectorAll('[role="dialog"]')).toHaveLength(2);
    expect(button(body, "轨迹内容").closest<HTMLElement>('[role="dialog"]')!.style.pointerEvents).toBe("auto");
    await pointerClick(button(body, "轨迹内容"));
    expect(close).not.toHaveBeenCalled();
    await escape(body);
    expect(body.querySelectorAll('[role="dialog"]')).toHaveLength(1);
    expect(button(body, "查看原始轨迹").closest<HTMLElement>('[role="dialog"]')!.style.pointerEvents).toBe("auto");
    expect(close).not.toHaveBeenCalled();
  } finally { await view.unmount(); restore(); }
});
