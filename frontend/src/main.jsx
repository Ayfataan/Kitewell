/* eslint-disable react-refresh/only-export-components */
import { Buffer } from "buffer";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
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
