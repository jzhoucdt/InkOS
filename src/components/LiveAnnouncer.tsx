import { useEffect, useState } from 'react';

export type LivePoliteness = 'polite' | 'assertive';

interface LiveAnnouncement {
  id: number;
  message: string;
  politeness: LivePoliteness;
}

type Listener = (announcement: LiveAnnouncement) => void;

const listeners = new Set<Listener>();
let nextId = 1;

export function announceLiveMessage(message: string, politeness: LivePoliteness = 'polite'): void {
  const trimmed = message.trim();
  if (!trimmed) return;
  const payload: LiveAnnouncement = { id: nextId++, message: trimmed, politeness };
  for (const listener of listeners) listener(payload);
}

export function LiveAnnouncer() {
  const [polite, setPolite] = useState('');
  const [assertive, setAssertive] = useState('');

  useEffect(() => {
    const timers: Partial<Record<LivePoliteness, number>> = {};

    const schedule = (politeness: LivePoliteness, message: string) => {
      const setter = politeness === 'assertive' ? setAssertive : setPolite;
      if (timers[politeness] !== undefined) {
        window.clearTimeout(timers[politeness]);
        delete timers[politeness];
      }
      setter((current) => {
        if (current !== message) return message;
        timers[politeness] = window.setTimeout(() => {
          delete timers[politeness];
          setter(message);
        }, 20);
        return '';
      });
    };

    const handleAnnouncement: Listener = ({ message, politeness }) => {
      schedule(politeness, message);
    };

    listeners.add(handleAnnouncement);
    return () => {
      listeners.delete(handleAnnouncement);
      for (const timer of Object.values(timers)) {
        if (timer !== undefined) window.clearTimeout(timer);
      }
    };
  }, []);

  return (
    <>
      <div className="sr-only" role="status" aria-live="polite" aria-atomic="true" data-testid="live-announcer-polite">
        {polite}
      </div>
      <div className="sr-only" role="alert" aria-live="assertive" aria-atomic="true" data-testid="live-announcer-assertive">
        {assertive}
      </div>
    </>
  );
}
