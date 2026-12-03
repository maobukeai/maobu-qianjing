import { describe, expect, spyOn, test } from "bun:test";
import { Window } from "happy-dom";
import * as React from "react";
import { act } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nProvider } from "./i18n.tsx";
import { EXPERT_PLAYBOOKS, LocalAssistantPage } from "./local-assistant.tsx";

type ElementView = { tag: string; attrs: Record<string, string> };
async function elementsIn(html: string, selector = "*"): Promise<ElementView[]> {
  const elements: ElementView[] = [];
  await new HTMLRewriter().on(selector, { element(element) {
    elements.push({ tag: element.tagName, attrs: Object.fromEntries(element.attributes) });
  } }).transform(new Response(html)).text();
  return elements;
}
function render(active = true): string {
  return renderToStaticMarkup(<I18nProvider><LocalAssistantPage active={active} /></I18nProvider>);
}

describe("local assistant initial view", () => {
  test("opening or hiding the workspace starts no requests and opts out of workspace context", async () => {
    const failRequest = Object.assign(() => { throw new Error("render must not connect"); }, { preconnect: globalThis.fetch.preconnect });
    const network = spyOn(globalThis, "fetch").mockImplementation(failRequest);
    try {
      for (const active of [true, false]) {
        const html = render(active);
        const elements = await elementsIn(html);
        const workspace = elements.find(element => element.attrs.class?.split(" ").includes("assistant-workspace"))!;
        expect(Object.hasOwn(workspace.attrs, "hidden")).toBe(!active);
        const checkboxes = elements.filter(element => element.tag === "input" && element.attrs.type === "checkbox");
        expect(checkboxes).toHaveLength(2);
        for (const checkbox of checkboxes) expect(checkbox.attrs.checked).toBeUndefined();
        expect(elements.filter(element => ["iframe", "img", "script", "form"].includes(element.tag))).toHaveLength(0);
      }
      expect(network).not.toHaveBeenCalled();
    } finally { network.mockRestore(); }
  });

  test("the connection and composer have labels and sending is disabled before an explicit connection", async () => {
    const html = render();
    const elements = await elementsIn(html);
    const connectionInput = (await elementsIn(html, "label.fld > input"))[0]!;
    expect(connectionInput.attrs.value).toBe("http://127.0.0.1:11434");
    expect(connectionInput.attrs.disabled).toBeUndefined();
    expect(await elementsIn(html, "label.assistant-draft > textarea")).toHaveLength(1);
    expect(await elementsIn(html, "label.assistant-draft > .sr-only")).toHaveLength(1);
    expect(await elementsIn(html, "label > input[type=checkbox]")).toHaveLength(2);
    expect(await elementsIn(html, 'input[data-assistant-proposal-toggle="true"]')).toHaveLength(1);
    const buttons = elements.filter(element => element.tag === "button");
    expect(buttons.every(element => element.attrs.type === "button")).toBe(true);
    expect(buttons.filter(element => Object.hasOwn(element.attrs, "disabled"))).toHaveLength(1);
    const settings = (await elementsIn(html, '.assistant-tools-actions button[aria-expanded]'))[0]!;
    expect(settings.attrs.class?.split(" ")).toContain("primary");
    expect(settings.attrs.disabled).toBeUndefined();
    expect((await elementsIn(html, '.assistant-composer .btn.primary'))[0]!.attrs.disabled).toBeDefined();
    expect(elements.some(element => element.tag === "select")).toBe(false);
  });

  test("the keyboard-scrollable log leaves live updates to the concise task status", async () => {
    const elements = await elementsIn(render());
    const conversation = elements.find(element => element.tag === "section" && element.attrs.class === "assistant-chat")!;
    expect(conversation.attrs["aria-label"]?.trim().length).toBeGreaterThan(0);
    const log = elements.find(element => element.attrs.role === "log")!;
    expect(log.attrs["aria-live"]).toBe("off");
    expect(log.attrs.tabindex).toBe("0");
    expect(log.attrs["aria-label"]?.trim().length).toBeGreaterThan(0);
    expect(await elementsIn(render(), '.assistant-task-progress [role="status"]')).toHaveLength(1);
    const progress = (await elementsIn(render(), '.assistant-task-progress'))[0]!;
    expect(Object.hasOwn(progress.attrs, "hidden")).toBe(true);
    const explanation = (await elementsIn(render(), 'details.assistant-session-guide'))[0]!;
    expect(Object.hasOwn(explanation.attrs, "open")).toBe(false);
    expect(await elementsIn(render(), '.assistant-session-guide .assistant-session-caption')).toHaveLength(1);
    expect(await elementsIn(render(), '.assistant-session-guide-content > p')).toHaveLength(3);
    const guide = elements.find(element => element.tag === "a")!;
    expect(guide.attrs.href).toBe("https://docs.ollama.com/faq");
    expect(guide.attrs.target).toBe("_blank");
    expect(guide.attrs.rel?.split(" ")).toEqual(expect.arrayContaining(["noopener", "noreferrer"]));
  });

  test("the optional MCP action appears only with a navigation callback and never runs on render", async () => {
    let opened = 0;
    const selector = ".assistant-session-info > button";
    expect(await elementsIn(render(), selector)).toHaveLength(0);
    const html = renderToStaticMarkup(<I18nProvider><LocalAssistantPage active onOpenMcp={() => { opened++; }} /></I18nProvider>);
    const action = (await elementsIn(html, selector))[0]!;
    expect(action.attrs.type).toBe("button");
    expect(action.attrs.disabled).toBeUndefined();
    expect(opened).toBe(0);
  });

  test("empty conversation renders 4 enabled Quick Expert Playbook cards with type=button", async () => {
    const html = render();
    const cards = await elementsIn(html, "button[data-assistant-playbook]");
    expect(cards).toHaveLength(4);
    expect(cards.every(card => card.attrs.type === "button")).toBe(true);
    expect(cards.every(card => !Object.hasOwn(card.attrs, "disabled"))).toBe(true);
    for (const playbook of EXPERT_PLAYBOOKS) {
      expect(html).toContain(playbook.title.replaceAll("&", "&amp;"));
    }
  });

  test("clicking a Quick Expert Playbook fills the draft, focuses input, and sends zero requests", async () => {
    const dom = new Window({ url: "http://127.0.0.1/" });
    dom.localStorage.setItem("aliasmode.shell.language", "en-US");
    const prev = new Map<string, PropertyDescriptor | undefined>();
    const setGlobal = (key: string, value: unknown) => {
      prev.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
      Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
    };
    const fetchCalls: string[] = [];
    const fakeFetch = Object.assign(async (input: RequestInfo | URL) => {
      const path = new URL(String(input), "http://127.0.0.1").pathname;
      fetchCalls.push(path);
      if (path === "/ui/api/shell-language") return Response.json({ ok: true, language: "en-US" });
      throw new Error(`Unexpected request ${path}`);
    }, { preconnect: globalThis.fetch.preconnect });
    setGlobal("window", dom);
    setGlobal("document", dom.document);
    setGlobal("navigator", dom.navigator);
    setGlobal("localStorage", dom.localStorage);
    setGlobal("HTMLElement", dom.HTMLElement);
    setGlobal("HTMLTextAreaElement", dom.HTMLTextAreaElement);
    setGlobal("Element", dom.Element);
    setGlobal("Node", dom.Node);
    setGlobal("Event", dom.Event);
    setGlobal("MouseEvent", dom.MouseEvent);
    setGlobal("fetch", fakeFetch);
    setGlobal("IS_REACT_ACT_ENVIRONMENT", true);

    const { createRoot } = await import("react-dom/client");
    const rawContainer = dom.document.createElement("div");
    dom.document.body.appendChild(rawContainer);
    const container = rawContainer as unknown as HTMLElement;
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(<I18nProvider><LocalAssistantPage active /></I18nProvider>);
      });
      await act(async () => { await new Promise(r => setTimeout(r, 15)); });
      const initialCalls = fetchCalls.filter(path => path !== "/ui/api/shell-language");
      expect(initialCalls).toHaveLength(0);

      const cards = [...container.querySelectorAll<HTMLButtonElement>("button[data-assistant-playbook]")];
      expect(cards).toHaveLength(4);
      const textarea = container.querySelector<HTMLTextAreaElement>("textarea")!;

      for (let i = 0; i < EXPERT_PLAYBOOKS.length; i++) {
        await act(async () => { cards[i]!.click(); });
        expect(textarea.value).toBe(EXPERT_PLAYBOOKS[i]!.prompt);
        expect(dom.document.activeElement as unknown).toBe(textarea);
      }

      expect(container.querySelectorAll(".assistant-message")).toHaveLength(0);
      expect(fetchCalls.filter(path => path !== "/ui/api/shell-language")).toHaveLength(0);
    } finally {
      await act(async () => { root.unmount(); await new Promise(r => setTimeout(r, 15)); });
      await dom.happyDOM.waitUntilComplete();
      await dom.close();
      for (const [k, desc] of prev) {
        if (desc) Object.defineProperty(globalThis, k, desc);
        else Reflect.deleteProperty(globalThis, k);
      }
    }
  });
});
