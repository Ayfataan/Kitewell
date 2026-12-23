import { useEffect, useRef } from "react";

/** Same slug the panel ids use in App.jsx. */
function tabSlug(tab) {
  return String(tab).toLowerCase().replace(/\s+/g, "-");
}

/**
 * Issue #787: the full ARIA tabs pattern.
 * Roving tabindex, Left/Right arrows, Home/End, activation on click/Enter/Space,
 * and focus moves to the panel heading after a tab change.
 */
export default function TabBar({ tabs, activeTab, onChange, label = "Lab sections" }) {
  const tabRefs = useRef([]);
  const mountedRef = useRef(false);

  const activate = (tab, index) => {
    onChange(tab);
    tabRefs.current[index]?.focus();
  };

  const onKeyDown = (event, index) => {
    let nextIndex;
    if (event.key === "ArrowRight") nextIndex = (index + 1) % tabs.length;
    else if (event.key === "ArrowLeft") nextIndex = (index - 1 + tabs.length) % tabs.length;
    else if (event.key === "Home") nextIndex = 0;
    else if (event.key === "End") nextIndex = tabs.length - 1;
    else if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      activate(tabs[index], index);
      return;
    } else return;
    event.preventDefault();
    activate(tabs[nextIndex], nextIndex);
  };

  useEffect(() => {
    if (!mountedRef.current) {
      mountedRef.current = true;
      return;
    }
    const panel = document.getElementById(`panel-${tabSlug(activeTab)}`);
    if (!panel) return;
    const heading = panel.querySelector("h1, h2, h3, [data-panel-heading]");
    if (heading) {
      if (!heading.hasAttribute("tabindex")) heading.setAttribute("tabindex", "-1");
      heading.focus();
    }
  }, [activeTab]);

  return (
    <nav className="tabs" aria-label={label} role="tablist">
      {tabs.map((tab, index) => {
        const isActive = activeTab === tab;
        return (
          <button
            key={tab}
            ref={(element) => {
              tabRefs.current[index] = element;
            }}
            id={`tab-${tabSlug(tab)}`}
            type="button"
            role="tab"
            className={`tab ${isActive ? "tab--active" : ""}`}
            aria-selected={isActive}
            aria-controls={`panel-${tabSlug(tab)}`}
            tabIndex={isActive ? 0 : -1}
            onClick={() => activate(tab, index)}
            onKeyDown={(event) => onKeyDown(event, index)}
          >
            {tab}
          </button>
        );
      })}
    </nav>
  );
}
