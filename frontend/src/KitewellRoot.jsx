import { useEffect, useState } from "react";
import App from "./App.jsx";
import BrowserStorageSettings from "./BrowserStorageSettings.jsx";
import { reloadNetworkPreferences } from "./network";

export default function KitewellRoot() {
  const [settings, setSettings] = useState(window.location.hash === "#storage");
  useEffect(() => {
    const route = () => {
      reloadNetworkPreferences();
      setSettings(window.location.hash === "#storage");
    };
    window.addEventListener("hashchange", route);
    return () => window.removeEventListener("hashchange", route);
  }, []);
  return <>
    <nav className="section__row" aria-label="Browser storage navigation">
      <a href={settings ? "#" : "#storage"}>{settings ? "Back to Kitewell" : "Browser storage"}</a>
    </nav>
    {settings ? <BrowserStorageSettings /> : <App />}
  </>;
}
