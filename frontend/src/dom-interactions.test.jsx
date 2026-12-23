// @vitest-environment jsdom
import { useState } from "react";
import { afterEach, expect, it } from "vitest";
import { renderFlow } from "./test-harness/renderFlow";

function Controls() {
  const [text, setText] = useState("");
  const [choice, setChoice] = useState("a");
  const [key, setKey] = useState("");
  return <div>
    <label>Text<input value={text} onChange={(event) => setText(event.target.value)} onKeyDown={(event) => setKey(event.key)} /></label>
    <label>Choice<select value={choice} onChange={(event) => setChoice(event.target.value)}>
      <option value="a">A</option><option value="b">B</option>
    </select></label>
    <button onClick={() => setText(`${text}!`)}>Apply</button>
    <output>{text}:{choice}:{key}</output>
  </div>;
}

let view;
afterEach(() => view?.unmount());

it("mounts JSX in jsdom and drives type, select, click and keyboard events", async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  view = renderFlow(Controls);
  await view.type("Text", "hello");
  await view.select("Choice", "b");
  await view.key("Text", "Enter");
  await view.click("Apply");
  expect(view.host.querySelector("output").textContent).toBe("hello!:b:Enter");
});
