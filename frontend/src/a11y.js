import { act } from "react";
import { createRoot } from "react-dom/client";
import axe from "axe-core";

/**
 * Issue #787: accessibility test helper.
 *
 * Renders a React element in the jsdom test environment and runs axe-core
 * against it. A violation fails the test with the rule id and the offending
 * element so the fix is obvious.
 */

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let container;
let root;

/** Render an element into the DOM and return the container + unmount. */
export async function renderElement(element, options = {}) {
  container = document.createElement("div");
  if (options.mountTo) options.mountTo.append(container);
  else document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root.render(element);
  });
  // Flush async effects once.
  await act(async () => {});
  return {
    container,
    rerender: async (next) => {
      await act(async () => {
        root.render(next);
      });
      await act(async () => {});
    },
    unmount: async () => {
      await act(async () => {
        root.unmount();
      });
      container.remove();
      root = null;
      container = null;
    },
  };
}

/** Run axe on a container and return its violations. */
export async function auditA11y(container) {
  if (!container) throw new Error("Render a component before running the audit.");
  const results = await axe.run(container, {
    resultTypes: ["violations"],
    rules: {
      // jsdom has no layout engine, so color-contrast cannot be measured here.
      "color-contrast": { enabled: false },
    },
  });
  return results.violations;
}

/** Format violations with the rule id and the element's HTML. */
export function formatViolations(violations) {
  return violations
    .map((violation) => {
      const nodes = (violation.nodes || [])
        .map((node) => `  - ${node.target?.join(" ") || node.html}`)
        .join("\n");
      return `${violation.id}: ${violation.help}\n${nodes}`;
    })
    .join("\n");
}

/**
 * Render and audit one component. Throws when axe reports a violation.
 *
 * @param {import("react").ReactElement} element
 * @returns {Promise<{ container: HTMLElement, unmount: () => Promise<void> }>}
 */
export async function expectNoA11yViolations(element, options = {}) {
  const rendered = await renderElement(element, options);
  try {
    const violations = await auditA11y(rendered.container);
    if (violations.length > 0) {
      throw new Error(
        `Accessibility violations for ${options.name || "component"}:\n${formatViolations(violations)}`
      );
    }
    return rendered;
  } catch (error) {
    await rendered.unmount();
    throw error;
  }
}
