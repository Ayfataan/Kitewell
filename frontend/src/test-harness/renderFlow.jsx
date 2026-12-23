import { act } from "react";
import { createRoot } from "react-dom/client";

/** Mount any component with injected props and interact through DOM events. */
export function renderFlow(Component, props = {}) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  act(() => root.render(<Component {...props} />));

  const field = (label) => {
    const match = [...host.querySelectorAll("label")].find((item) => item.firstChild?.textContent.trim() === label);
    const control = match?.control ?? (match?.htmlFor && host.querySelector(`#${match.htmlFor}`));
    if (!control) throw new Error(`No field labelled ${label}`);
    return control;
  };
  return {
    host,
    field,
    button: (name) => {
      const found = [...host.querySelectorAll("button")].find((item) => item.textContent.trim() === name);
      if (!found) throw new Error(`No button named ${name}`);
      return found;
    },
    async type(label, value) {
      const control = field(label);
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(control instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype, "value").set;
        setter.call(control, value);
        control.dispatchEvent(new Event("input", { bubbles: true }));
        control.dispatchEvent(new Event("change", { bubbles: true }));
      });
    },
    async select(label, value) {
      const control = field(label);
      await act(async () => {
        control.value = value;
        control.dispatchEvent(new Event("change", { bubbles: true }));
      });
    },
    async click(name) { await act(async () => this.button(name).click()); },
    async key(label, key) { await act(async () => field(label).dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }))); },
    unmount() { act(() => root.unmount()); host.remove(); },
  };
}
