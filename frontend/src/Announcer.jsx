import { useEffect, useState } from "react";
import { getAnnouncements, subscribeAnnouncements } from "./announcer";

/** Polite and assertive live regions, fed by the shared announcer store. */
export default function Announcer() {
  const [messages, setMessages] = useState(getAnnouncements);

  useEffect(() => subscribeAnnouncements(setMessages), []);

  return (
    <div className="sr-only" data-testid="announcer">
      <div role="status" aria-live="polite" aria-atomic="true">
        {messages.polite}
      </div>
      <div role="alert" aria-live="assertive" aria-atomic="true">
        {messages.assertive}
      </div>
    </div>
  );
}
