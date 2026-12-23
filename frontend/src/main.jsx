/* eslint-disable react-refresh/only-export-components */
import { Buffer } from "buffer";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "@fontsource-variable/dm-sans/opsz.css";
import "@fontsource-variable/dm-sans/opsz-italic.css";
import "@fontsource-variable/syne/index.css";
import "./App.css";
import KitewellRoot from "./KitewellRoot.jsx";
import { reloadNetworkPreferences } from "./network";
import { persistentStore } from "./persistentStore";

globalThis.Buffer = Buffer;

void persistentStore.open().then(() => {
  reloadNetworkPreferences();
  createRoot(document.getElementById("root")).render(
    <StrictMode>
      <KitewellRoot />
    </StrictMode>
  );
});
